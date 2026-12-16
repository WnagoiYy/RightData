package app

import (
	"archive/zip"
	"encoding/xml"
	"io"
	"strconv"
	"strings"
	"time"
)

// Inline strings preserve passwords, leading zeros and formula-looking names.
func writeInventory(out io.Writer, records []dataFileRecord) error {
	z := zip.NewWriter(out)
	for name, content := range map[string]string{
		"[Content_Types].xml":        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
		"_rels/.rels":                `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
		"xl/workbook.xml":            `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据库运维" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
	} {
		w, err := z.Create(name)
		if err != nil {
			return err
		}
		if _, err = io.WriteString(w, content); err != nil {
			return err
		}
	}
	w, err := z.Create("xl/worksheets/sheet1.xml")
	if err != nil {
		return err
	}
	if _, err = io.WriteString(w, `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="10" width="26" customWidth="1"/></cols><sheetData>`); err != nil {
		return err
	}
	row := func(values ...string) error {
		var b strings.Builder
		b.WriteString("<row>")
		for _, v := range values {
			b.WriteString(`<c t="inlineStr"><is><t xml:space="preserve">`)
			if e := xml.EscapeText(&b, []byte(v)); e != nil {
				return e
			}
			b.WriteString("</t></is></c>")
		}
		b.WriteString("</row>")
		_, e := io.WriteString(w, b.String())
		return e
	}
	if err = row("文件名", "数据库名称", "类型", "密码", "连接", "备注", "大小（字节）", "创建时间", "文件标识", "包内路径", "创建人标识"); err != nil {
		return err
	}
	for _, r := range records {
		var names []string
		for _, c := range r.Connections {
			names = append(names, c.Name)
		}
		created := ""
		if !r.CreatedAt.IsZero() {
			created = r.CreatedAt.Format(time.RFC3339)
		}
		kind := map[string]string{"system": "系统库", "business": "业务库", "log": "日志库", "attachments": "附件库"}[r.Kind]
		if err = row(r.Name, r.DatabaseName, kind, r.Password, strings.Join(names, "、"), r.Remark, strconv.FormatInt(r.Size, 10), created, r.ID, r.Path, r.OwnerID); err != nil {
			return err
		}
	}
	if _, err = io.WriteString(w, "</sheetData></worksheet>"); err != nil {
		return err
	}
	return z.Close()
}
