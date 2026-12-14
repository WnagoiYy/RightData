"""Run with the configured interpreter, e.g. python -B test/client/test_agent_analysis.py."""

import importlib.util
import sys
import unittest
from pathlib import Path
from unittest.mock import patch


path = Path(__file__).resolve().parents[2] / "client/src-tauri/src/agent/analyze.py"
spec = importlib.util.spec_from_file_location("analysis", path)
analysis = importlib.util.module_from_spec(spec)
spec.loader.exec_module(analysis)


class ReportReplay(unittest.TestCase):
    def setUp(self):
        self.source = {
            "kind": "json", "report": "测试报表", "hasFilters": True,
            "totalRows": 5, "analyzedRows": 3, "complete": False,
            "fields": [
                {"name": "city", "label": "城市", "dataType": "VARCHAR"},
                {"name": "id", "label": "编号", "dataType": "BIGINT"},
                {"name": "price", "label": "金额", "dataType": "DECIMAL"},
            ],
            "text": '[{"id":1,"city":"贵阳","price":0.10},{"id":2,"city":"贵阳","price":0.20},'
                    '{"id":3,"city":null,"price":null}]',
        }

    def test_batch_matches_single_steps_with_one_parse(self):
        steps = [{}, {"groupBy": "城市", "metric": "金额"}, {"metric": "price"}, {"groupBy": "city"}] * 2
        expected = [analysis.main(self.source, step.get("groupBy"), step.get("metric")) for step in steps]
        with patch.object(analysis, "load_rows", wraps=analysis.load_rows) as load:
            results = analysis.main(self.source, analyses=steps)["analyses"]
            load.assert_called_once_with(self.source)
        self.assertEqual(results, expected)
        self.assertEqual(results[1]["groups"][0]["sum"], "0.30")
        self.assertIsNone(results[1]["groups"][1]["filterValue"])
        self.assertFalse(results[0]["complete"])
        self.assertEqual(results[0]["totalRows"], 5)

    def test_invalid_metric_stops_before_later_steps(self):
        with patch.object(analysis, "analyze_report", wraps=analysis.analyze_report) as step:
            result = analysis.main(self.source, analyses=[{}, {"metric": "id"}, {"metric": "price"}])
            self.assertEqual(step.call_count, 2)
        self.assertEqual(result, {"error": analysis.main(self.source, metric="id")["error"]})

    def test_size_bound_is_identical_for_batch_and_single(self):
        self.source.update(kind="rows", rows=[{}] * (analysis.ROW_LIMIT + 1))
        single = analysis.main(self.source)
        self.assertIn("error", single)
        self.assertEqual(analysis.main(self.source, analyses=[{}, {}]), single)


def benchmark_report():
    """Compare one parse per step with one parse per replay, without process startup."""
    import gc
    import hashlib
    import json
    import time
    import tracemalloc

    n = 20_000
    rows = [
        {"id": i, "region": f"地区{i % 10}", "product": f"商品{i % 30}",
         "amount": f"{i % 135}.{i % 100:02d}", "quantity": i % 11, "order_date": f"2026-11-{i % 28 + 1:02d}"}
        for i in range(n)
    ]
    types = ["INT", "VARCHAR", "VARCHAR", "DECIMAL", "INT", "DATE"]
    fields = [{"name": name, "label": name, "dataType": dtype} for name, dtype in zip(rows[0], types)]
    source = {
        "kind": "json", "report": "测试订单", "hasFilters": False, "totalRows": n, "analyzedRows": n,
        "complete": True, "fields": fields, "text": json.dumps(rows, ensure_ascii=False, separators=(",", ":")),
    }
    del rows
    steps = [{}] + [{"groupBy": col, "metric": metric} for col in ("region", "product", "order_date")
                    for metric in ("amount", "quantity")] + [{"metric": "amount"}]

    def run(batch):
        if batch:
            return analysis.main(source, analyses=steps)["analyses"]
        return [analysis.main(source, step.get("groupBy"), step.get("metric")) for step in steps]

    expected = None
    for batch in (False, True, True, False):
        gc.collect()
        start = time.process_time()
        result = run(batch)
        elapsed = time.process_time() - start
        digest = hashlib.sha256(json.dumps(result, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        if expected and expected != digest:
            raise AssertionError("单步与批量报表结果不一致")
        expected = digest
        print("batch" if batch else "single", "cpu_seconds", round(elapsed, 3), "sha256", digest)
        del result
    for batch in (False, True):
        gc.collect()
        tracemalloc.start()
        result = run(batch)
        print("batch" if batch else "single", "traced_peak_bytes", tracemalloc.get_traced_memory()[1])
        tracemalloc.stop()
        del result


if __name__ == "__main__":
    if sys.argv[1:] == ["--benchmark"]:
        benchmark_report()
    else:
        unittest.main()
