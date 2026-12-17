use super::*;
#[test]
fn calendar_and_period() {
    let job = json!({"mode":"partition","periodField":"day","addPeriod":true});
    let days = date_window(
        &job,
        &json!({}),
        super::super::parse_date("20260301").unwrap(),
    )
    .unwrap();
    assert_eq!(days.len(), 10);
    let d = *days.last().unwrap();
    assert_eq!(
        DateVariables::new(d).sql("select '${taskid}'").unwrap(),
        "select '20260228'"
    );
    assert_eq!(
        period_rows(json!({"rows":[{"id":"001"}]}), &job, d).unwrap(),
        json!([{"id":"001","day":"20260228"}])
    );
}
#[test]
fn development_native() {
    let Ok(folder) = std::env::var("RD_DUCKDB_TEST") else {
        return;
    };
    let root = Path::new(&folder);
    let tmp = root.join("perf");
    fs::create_dir_all(&tmp).unwrap();
    let sql = |s: &str| engine::execute(&json!({"root":root,"temp":tmp,"sql":s}));
    assert_eq!(
        sql("SELECT version() AS version").unwrap()["rows"][0]["version"],
        format!("v{}", components::VERSION)
    );
    let xlsx = root
        .join("../../client/fixtures/workflow-sources/sheet.xlsx")
        .to_string_lossy()
        .replace('\\', "/");
    assert!(sql(&format!("select * from read_xlsx('{xlsx}') limit 1")).unwrap()["rowCount"] == 1);
    let csv = tmp.join("million.csv");
    use std::io::Write;
    let mut f = std::io::BufWriter::new(fs::File::create(&csv).unwrap());
    writeln!(f, "id,amount").unwrap();
    for i in 0..1000000 {
        writeln!(f, "{i},1").unwrap();
    }
    drop(f);
    let t = std::time::Instant::now();
    let path = csv.to_string_lossy().replace('\\', "/");
    let aggregate = sql(&format!("select sum(amount) as n from read_csv('{path}')")).unwrap();
    assert_eq!(aggregate["rows"][0]["n"], "1000000");
    println!("million CSV aggregate: {:?}", t.elapsed());
    let t = std::time::Instant::now();
    let out = sql("select i, i*2 as amount from range(100000) t(i)").unwrap();
    assert_eq!(out["rowCount"], 100000);
    println!("100k rows: {:?}", t.elapsed());
    assert!(sql("select 1);select 2;select (1").is_err());
    let result=engine::execute(&json!({"root":root,"temp":tmp,"sources":[{"alias":"source","rows":[{"code":"001"}]}],"sql":"select code from source"})).unwrap();
    assert_eq!(result["rows"][0]["code"], "001");
    assert!(
        check_value(&sql(&format!("SELECT COUNT(*) > 0 FROM glob('{path}')")).unwrap()).unwrap()
    );
    assert!(
        !check_value(&sql(&format!("SELECT COUNT(*) FROM glob('{path}.missing')")).unwrap())
            .unwrap()
    );
    let empty=engine::execute(&json!({"root":root,"temp":tmp,"sources":[{"alias":"source","rows":[],"columns":["code"]}],"sql":"select code from source"})).unwrap();
    assert_eq!(empty["rowCount"], 0);
    fs::remove_file(csv).unwrap();
}

#[test]
fn direct_text_and_daily_retry() {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../test/results")
        .join(uuid::Uuid::new_v4().to_string());
    fs::create_dir_all(&folder).unwrap();
    let path = folder.join("orders.txt");
    let cfg = json!({"type":"file","path":path,"encoding":"GBK","delimiter":"|"});
    let job = json!({"id":"retry","sources":[cfg]});
    let day = super::super::parse_date("20260228").unwrap();
    assert_eq!(
        signature(&job, day).unwrap_err().code,
        "development_waiting"
    );
    fs::write(&path, encoding_rs::GBK.encode("编号|城市\n001|贵阳\n").0).unwrap();
    let result = files(&cfg, false).unwrap();
    assert_eq!(result["rows"][0]["编号"], "001");
    assert_eq!(result["rows"][0]["城市"], "贵阳");
    let sig = signature(&job, day).unwrap();
    let body = json!({"signature":sig,"state":"succeeded"});
    db(&folder)
        .unwrap()
        .execute(
            "INSERT INTO logs VALUES('x','retry','20260228',unixepoch(),?)",
            [body.to_string()],
        )
        .unwrap();
    assert!(completed(&folder, &job, "20260228", &sig).unwrap());
    let mut record = json!({"task":"retry","id":"empty","day":"20260228","signature":sig,"rows":0,"state":"succeeded","at":OffsetDateTime::now_utc().unix_timestamp()});
    record_day(&folder, &record).unwrap();
    assert!(empty_completed(&folder, &job, "20260228", &sig).unwrap());
    assert!(!empty_completed(&folder, &job, "20260228", "changed").unwrap());
    record["id"] = json!("positive");
    record["rows"] = json!(3);
    record_day(&folder, &record).unwrap();
    assert!(!empty_completed(&folder, &job, "20260228", &sig).unwrap());
    fs::write(&path, b"id|city\n").unwrap();
    assert_eq!(files(&cfg, false).unwrap()["rowCount"], 0);
    fs::write(&path, b"new").unwrap();
    assert!(!completed(&folder, &job, "20260228", &signature(&job, day).unwrap()).unwrap());
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn one_batch_per_period() {
    let source = json!({"alias":"甲","rows":[{"编号":"001","城市":"贵阳"}]});
    let second = json!({"alias":"乙","rows":[{"城市":"遵义","编号":"002"}]});
    let merged = merge_sources(vec![source.clone(), second]).unwrap();
    assert_eq!(merged["rowCount"], 2);
    assert_eq!(merged["rows"][1]["编号"], "002");
    let empty = json!({"alias":"乙","rows":[],"columns":["编号","城市"]});
    assert_eq!(
        merge_sources(vec![empty.clone(), source.clone()]).unwrap()["rowCount"],
        1
    );
    assert_eq!(
        merge_sources(vec![empty.clone(), empty]).unwrap()["rowCount"],
        0
    );
    for other in [
        json!({"alias":"乙"}),
        json!({"alias":"乙","rows":[{"城市":"遵义"}]}),
    ] {
        assert!(
            merge_sources(vec![source.clone(), other])
                .unwrap_err()
                .message
                .contains("乙")
        );
    }
}

#[test]
fn readiness_checks() {
    assert!(!has_query("-- CSV 示例\n-- SELECT 1;"));
    assert!(has_query("-- 示例\nSELECT 1;"));
    let split = crate::workflow_sql::checks;
    assert!(split("-- 示例 SELECT 1;\n /* ; */").unwrap().is_empty());
    let sql = "SELECT ';' AS test; -- ;\n SELECT 2;/* ; */";
    assert_eq!(split(sql).unwrap().len(), 2);
    assert!(split("select 1; delete from orders").is_err());
    assert!(crate::workflow_sql::read_only(sql, false).is_err());
    for value in [json!(true), json!("TRUE"), json!(1), json!("0.5")] {
        assert!(check_value(&json!({"rows":[{"x":value}]})).unwrap());
    }
    for value in [
        json!(null),
        json!("false"),
        json!(false),
        json!(-1),
        json!(0),
    ] {
        assert!(!check_value(&json!({"rows":[{"x":value}]})).unwrap());
    }
    assert!(!check_value(&json!({"rows":[]})).unwrap());
    assert!(check_value(&json!({"rows":[{"a":1},{"a":1}]})).is_err());
    assert!(check_value(&json!({"rows":[{"a":1,"b":2}]})).is_err());
    assert!(check_value(&json!({"rows":[{"a":"ok"}]})).is_err());
}
#[test]
fn collection_uses_query_order_and_reserves_period() {
    let job = json!({"mode":"partition","addPeriod":true,"periodField":"日期","mapping":{"offer_id":"错误列","a":""}});
    let schema = json!({"fields":[{"name":"业务ID"},{"name":"日期"},{"name":"名称"}]});
    let mut first = json!({"columns":["offer_id","a"],"rows":[{"a":"名称甲","offer_id":"001"}]});
    let mut second = json!({"columns":["名称","业务ID"],"rows":[{"业务ID":null,"名称":"002"}]});
    align_columns(&mut first, &job, &schema).unwrap();
    align_columns(&mut second, &job, &schema).unwrap();
    let day = super::super::parse_date("20261216").unwrap();
    let result = period_rows(merge_sources(vec![first, second]).unwrap(), &job, day).unwrap();
    assert_eq!(
        result,
        json!([{"业务ID":"001","名称":"名称甲","日期":"20261216"},{"业务ID":"002","名称":null,"日期":"20261216"}])
    );
    for mut bad in [
        json!({"rows":[{"a":1}]}),
        json!({"columns":["a"],"rows":[{"a":1}]}),
        json!({"columns":["a","b"],"rows":[{"a":1,"c":2}]}),
    ] {
        assert!(align_columns(&mut bad, &job, &schema).is_err());
    }
}
