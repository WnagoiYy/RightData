use super::catalog::invalid;
use crate::error::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use calamine::{Data, DataRef, Reader, Xlsx};
use std::io::Cursor;

const MAX_BYTES: usize = 32 * 1024 * 1024;

pub(super) fn to_csv(encoded: &str, sheet: Option<&str>) -> Result<Vec<u8>> {
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| invalid("工作簿 Base64 无效"))?;
    let archive =
        zip::ZipArchive::new(Cursor::new(&bytes)).map_err(|_| invalid("需要 .xlsx 工作簿"))?;
    if archive
        .decompressed_size()
        .is_none_or(|n| n > MAX_BYTES as u128)
    {
        return Err(invalid("工作簿解压后超过 32 MiB"));
    }
    let mut book = Xlsx::new(Cursor::new(bytes)).map_err(|_| invalid("工作簿内容无效"))?;
    let name = sheet
        .map(str::to_owned)
        .or_else(|| book.sheet_names().first().cloned())
        .ok_or_else(|| invalid("工作簿没有工作表"))?;
    let mut cells = book
        .worksheet_cells_reader(&name)
        .map_err(|_| invalid("找不到工作表或工作表不可读"))?;
    let mut csv = csv::Writer::from_writer(Vec::new());
    let mut row_number = None;
    let mut width = 0;
    let mut row = Vec::new();
    while let Some(cell) = cells
        .next_cell()
        .map_err(|_| invalid("工作表单元格不可读"))?
    {
        let (r, c) = cell.get_position();
        if matches!(cell.get_value(), DataRef::Empty) {
            continue;
        }
        if c >= 16384 || r >= 1_048_576 {
            return Err(invalid("单元格超出 Excel 工作表范围"));
        }
        if row_number != Some(r) && !row.is_empty() {
            write_row(&mut csv, &mut row, &mut width)?;
        }
        row_number = Some(r);
        let value = match Data::from(cell.get_value().clone()) {
            Data::Error(_) => return Err(invalid(format!("第 {} 行包含错误单元格", r + 1))),
            Data::DateTime(value) if !value.is_duration() => value
                .as_datetime()
                .ok_or_else(|| invalid("日期无效"))?
                .to_string(),
            Data::DateTime(_) => return Err(invalid("请将时长列转换为明确的数字或文本后再导入")),
            value => value.to_string(),
        };
        if row.len() <= c as usize {
            row.resize(c as usize + 1, String::new());
        }
        row[c as usize] = value;
    }
    if !row.is_empty() {
        write_row(&mut csv, &mut row, &mut width)?;
    }
    if width == 0 {
        return Err(invalid("工作表为空"));
    }
    csv.into_inner().map_err(|_| invalid("无法生成导入数据"))
}

fn write_row(
    csv: &mut csv::Writer<Vec<u8>>,
    row: &mut Vec<String>,
    width: &mut usize,
) -> Result<()> {
    if *width == 0 {
        if row.iter().any(|c| c.trim().is_empty()) {
            return Err(invalid("工作表首行必须包含连续的字段名"));
        }
        *width = row.len();
    } else if row.len() > *width {
        return Err(invalid("数据列数超过表头列数"));
    }
    row.resize(*width, String::new());
    csv.write_record(&*row)
        .map_err(|_| invalid("无法转换工作表行"))?;
    if csv.get_ref().len() > MAX_BYTES {
        return Err(invalid("导入数据超过 32 MiB"));
    }
    row.clear();
    Ok(())
}
