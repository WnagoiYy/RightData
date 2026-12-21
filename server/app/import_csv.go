package app

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

// Keep the verified, immutable input and one end offset per cell. The same
// bytes back the normal batches, key checks and ordered transaction retry.
type importCSV struct {
	text          string
	ends          []uint32
	width, height int
}

type csvCell struct {
	Text   string
	Quoted bool
}

func (csv *importCSV) cell(row, column int) csvCell {
	index := row*csv.width + column
	start := 0
	if index > 0 {
		start = int(csv.ends[index-1]) + 1
	}
	value := csv.text[start:csv.ends[index]]
	if len(value) > 0 && value[0] == '"' {
		// Validation guarantees the closing quote. Most quoted cells also share
		// the input string because ReplaceAll does not copy when there is no escape.
		return csvCell{Text: strings.ReplaceAll(value[1:len(value)-1], `""`, `"`), Quoted: true}
	}
	return csvCell{Text: value}
}

func readImportCSV(upload storedFileRecord, limit int64, expectedSHA256 string) (*importCSV, error) {
	file, err := os.Open(upload.Path)
	if err != nil {
		return nil, Error(409, "upload_missing", "导入上传文件缺失")
	}
	defer file.Close()
	var data strings.Builder
	if upload.Size > 0 && upload.Size <= min(limit, 256<<20) {
		data.Grow(int(upload.Size))
	}
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(&data, hash), io.LimitReader(file, limit+1))
	if err != nil {
		return nil, Error(422, "upload_read_failed", "无法读取导入上传")
	}
	if size > limit || size > 1<<32-1 {
		return nil, Error(413, "upload_too_large", "导入上传超过大小限制")
	}
	if expectedSHA256 == "" || !strings.EqualFold(expectedSHA256, hex.EncodeToString(hash.Sum(nil))) {
		return nil, Error(409, "upload_changed", "导入上传内容已变化，请重新上传并创建任务")
	}
	return parseStrictCSV(data.String())
}

func parseStrictCSV(data string) (*importCSV, error) {
	const (
		maxCSVColumns = 1024
		maxCSVRows    = 250000
		maxCSVCells   = 2000000
	)
	if len(data) == 0 {
		return nil, Error(422, "empty_csv", "CSV 文件为空")
	}
	if strings.HasPrefix(data, "\uFEFF") {
		return nil, Error(422, "csv_bom_not_allowed", "CSV 必须为 UTF-8 且不含 BOM")
	}
	if !utf8.ValidString(data) || strings.IndexByte(data, 0) >= 0 {
		return nil, Error(422, "invalid_csv_encoding", "CSV 必须为有效 UTF-8 文本")
	}

	// Delimiters inside quotes only overestimate this bounded allocation.
	capacity := min(maxCSVCells, 1+strings.Count(data, ",")+strings.Count(data, "\n"))
	csv := &importCSV{text: data, ends: make([]uint32, 0, capacity)}
	start, columns, badWidth := 0, 0, 0
	quoted, closed := false, false
	for i := 0; i <= len(data); i++ {
		// A missing final LF terminates exactly one record.
		b := byte('\n')
		if i < len(data) {
			b = data[i]
		} else if quoted {
			return nil, Error(422, "invalid_csv_quote", "CSV 存在未闭合的引号字段")
		} else if start == i && columns == 0 {
			break
		}
		if b == '\r' {
			return nil, Error(422, "invalid_csv_line_ending", "CSV 必须使用 LF 换行")
		}
		if quoted {
			if b == '"' {
				if i+1 < len(data) && data[i+1] == '"' {
					i++
				} else {
					quoted, closed = false, true
				}
			}
			continue
		}
		if closed && b != ',' && b != '\n' {
			return nil, Error(422, "invalid_csv_quote", "CSV 引号字段结束后只能跟逗号或换行")
		}
		switch b {
		case '"':
			if i != start {
				return nil, Error(422, "invalid_csv_quote", "CSV 字段中的双引号必须正确转义")
			}
			quoted = true
		case ',', '\n':
			if columns >= maxCSVColumns {
				return nil, Error(422, "csv_too_many_columns", "CSV 每条记录不能超过 1024 个字段")
			}
			columns++
			csv.ends = append(csv.ends, uint32(i))
			start, closed = i+1, false
			if b == ',' {
				continue
			}
			csv.height++
			if csv.height > maxCSVRows || len(csv.ends) > maxCSVCells {
				return nil, Error(413, "csv_record_limit", "CSV 记录过多，请拆分文件后分批导入")
			}
			if csv.height == 1 {
				csv.width = columns
			} else if columns != csv.width && badWidth == 0 {
				badWidth = csv.height
			}
			columns = 0
		}
	}
	// As before, syntax and size errors take priority over unequal row widths.
	if badWidth != 0 {
		return nil, Error(422, "csv_field_count_mismatch", fmt.Sprintf("CSV 第 %d 条逻辑记录字段数量不一致", badWidth))
	}
	return csv, nil
}
