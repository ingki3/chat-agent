#!/usr/bin/env python3
"""Builds the workbook fixtures of `xlsx_fill` (#329) in this folder, with the standard library only:

    python3 -I fixtures/xlsx/make-fixtures.py

The outputs are committed; tests never run this. Every part is written by hand, so each workbook holds exactly what
its test expects, in the shapes Excel itself writes (shared and array formulas, `mc:Ignorable` extensions, notes with
their VML, an Excel table, a chart) — and the bytes are the same on every run (fixed dates, fixed order, no folder
entries).

- `fill-form.xlsx`: four sheets. "명단" (sheet-1): a header row A1:BC1, rows 2–136 with names, numbers, a hidden
  column E and a shared formula in AA; AB:AO are empty cells with an input style, AP:BC have no cells but a column
  style — the 135 × 28 = 3,780 cells AB2:BC136 the tests fill; a note on A1, a merged footer A137:C137, a list
  validation and a conditional format. "양식" (sheet-2): a formula, a shared formula, an array formula, a merged
  E2:F3, a cell with a value, an empty styled cell, an Excel table J1:L4, a row with its own style and missing rows.
  "요약" (sheet-3): formulas over 명단 and a chart. "숨김" (sheet-4): a hidden sheet.
- `fill-variants.xlsx`: what Excel does not write but a workbook may hold — no `calcPr` (and an `extLst` after it), a
  sheet with an `x:` prefix, a byte order mark, CRLF and indentation, cells without addresses, a self-closing row, a
  row with its own `extLst`; and an empty sheet (`<sheetData/>`).
"""
import os
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
DATE = (2026, 12, 12, 0, 0, 0)

MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG = "http://schemas.openxmlformats.org/package/2006/relationships"
MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
X14AC = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac"
XR = "http://schemas.microsoft.com/office/spreadsheetml/2014/revision"
X15 = "http://schemas.microsoft.com/office/spreadsheetml/2010/11/main"
HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
CT_SHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"


def write(name, entries):
    """A ZIP of (name, text) entries, deflated, in this order, with a fixed date and no folder entries."""
    with zipfile.ZipFile(os.path.join(HERE, name), "w") as z:
        for part, text in entries:
            info = zipfile.ZipInfo(part, date_time=DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o600 << 16
            z.writestr(info, text.encode("utf-8") if isinstance(text, str) else text)


def col(n):
    s = ""
    while n:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def rels(items):
    return (
        HEAD
        + '<Relationships xmlns="%s">' % PKG
        + "".join('<Relationship Id="%s" Type="%s" Target="%s"/>' % i for i in items)
        + "</Relationships>"
    )


def types(overrides, extra_defaults=()):
    return (
        HEAD
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + "".join('<Default Extension="%s" ContentType="%s"/>' % d for d in extra_defaults)
        + "".join('<Override PartName="%s" ContentType="%s"/>' % o for o in overrides)
        + "</Types>"
    )


CORE = (
    HEAD
    + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
    ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"'
    ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>가족</dc:creator>'
    '<dcterms:created xsi:type="dcterms:W3CDTF">2026-12-12T00:00:00Z</dcterms:created></cp:coreProperties>'
)
APP = (
    HEAD
    + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
    "<Application>Microsoft Excel</Application><DocSecurity>0</DocSecurity></Properties>"
)

STYLES = (
    HEAD
    + '<styleSheet xmlns="%s">' % MAIN
    + '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts>'
    '<fonts count="2"><font><sz val="11"/><name val="맑은 고딕"/><family val="3"/><charset val="129"/></font>'
    '<font><b/><sz val="11"/><name val="맑은 고딕"/><family val="3"/><charset val="129"/></font></fonts>'
    '<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/><bgColor indexed="64"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/><bgColor indexed="64"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE2EFDA"/><bgColor indexed="64"/></patternFill></fill></fills>'
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
    '<border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/><diagonal/></border></borders>'
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    '<cellXfs count="10"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>'
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>'
    '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFill="1" applyBorder="1"/>'
    '<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1"/>'
    '<xf numFmtId="0" fontId="0" fillId="4" borderId="0" xfId="0" applyFill="1"/></cellXfs>'
    '<cellStyles count="1"><cellStyle name="표준" xfId="0" builtinId="0"/></cellStyles>'
    '<dxfs count="1"><dxf><font><color rgb="FF9C0006"/></font></dxf></dxfs>'
    "</styleSheet>"
)

NAMES = ["김민준", "이서연", "박지호", "최수아", "정도윤", "강하은", "조예준", "윤지우"]


class Strings:
    def __init__(self):
        self.items = []
        self.index = {}
        self.count = 0

    def __call__(self, s):
        self.count += 1
        if s not in self.index:
            self.index[s] = len(self.items)
            self.items.append(s)
        return self.index[s]

    def xml(self):
        return (
            HEAD
            + '<sst xmlns="%s" count="%d" uniqueCount="%d">' % (MAIN, self.count, len(self.items))
            + "".join("<si><t>%s</t></si>" % esc(s) for s in self.items)
            + "</sst>"
        )


def roster(ss):
    """명단: header A1:BC1, rows 2–136 (A name, B grade, C:Z numbers, AA a shared SUM), AB:AO empty input cells."""
    rows = []
    head = ["이름", "학년"] + ["과목%d" % i for i in range(1, 25)] + ["합계"] + ["조사%d" % i for i in range(1, 29)]
    cells = "".join('<c r="%s1" s="1" t="s"><v>%d</v></c>' % (col(i + 1), ss(h)) for i, h in enumerate(head))
    rows.append('<row r="1" spans="1:55" x14ac:dyDescent="0.3">%s</row>' % cells)
    sums = {}
    for n in range(2, 137):
        grade = n % 6 + 1
        nums = [((n * 7 + c * 13) % 97) + c for c in range(3, 27)]
        total = grade + sum(nums)
        sums[n] = total
        c = '<c r="A%d" t="s"><v>%d</v></c><c r="B%d"><v>%d</v></c>' % (n, ss(NAMES[(n - 2) % 8]), n, grade)
        c += "".join('<c r="%s%d"><v>%d</v></c>' % (col(k + 3), n, v) for k, v in enumerate(nums))
        if n == 2:
            c += '<c r="AA2"><f t="shared" ref="AA2:AA136" si="0">SUM(B2:Z2)</f><v>%d</v></c>' % total
        else:
            c += '<c r="AA%d"><f t="shared" si="0"/><v>%d</v></c>' % (n, total)
        c += "".join('<c r="%s%d" s="7"/>' % (col(k), n) for k in range(28, 42))
        rows.append('<row r="%d" spans="1:55" x14ac:dyDescent="0.3">%s</row>' % (n, c))
    rows.append(
        '<row r="137" spans="1:3" x14ac:dyDescent="0.3"><c r="A137" t="s"><v>%d</v></c><c r="B137"/><c r="C137"/></row>'
        % ss("작성: 가족 (이 줄은 병합)")
    )
    xml = (
        HEAD
        + '<worksheet xmlns="%s" xmlns:r="%s" xmlns:mc="%s" mc:Ignorable="x14ac xr" xmlns:x14ac="%s" xmlns:xr="%s"'
        ' xr:uid="{6F1E0A5C-0000-4000-8000-000000000001}">' % (MAIN, REL, MC, X14AC, XR)
        + '<dimension ref="A1:BC137"/>'
        '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2"'
        ' activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="AB2" sqref="AB2"/>'
        "</sheetView></sheetViews>"
        '<sheetFormatPr defaultRowHeight="16.5" x14ac:dyDescent="0.3"/>'
        '<cols><col min="1" max="1" width="10.625" customWidth="1"/><col min="5" max="5" width="0" hidden="1"'
        ' customWidth="1"/><col min="28" max="41" width="12" style="7" customWidth="1"/><col min="42" max="55"'
        ' width="12" style="8" customWidth="1"/></cols>'
        "<sheetData>" + "".join(rows) + "</sheetData>"
        '<mergeCells count="1"><mergeCell ref="A137:C137"/></mergeCells>'
        '<conditionalFormatting sqref="B2:B136"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan">'
        "<formula>5</formula></cfRule></conditionalFormatting>"
        '<dataValidations count="1"><dataValidation type="list" allowBlank="1" showInputMessage="1"'
        ' showErrorMessage="1" sqref="AB2:AB136"><formula1>"예,아니오"</formula1></dataValidation></dataValidations>'
        '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
        '<legacyDrawing r:id="rId1"/></worksheet>'
    )
    return xml, sums


def form(ss):
    """양식: the cells the skip rules are tried on."""
    r = []
    r.append(
        '<row r="1" spans="1:12"><c r="A1" t="s"><v>%d</v></c><c r="J1" t="s"><v>%d</v></c>'
        '<c r="K1" t="s"><v>%d</v></c><c r="L1" t="s"><v>%d</v></c></row>' % (ss("항목"), ss("열1"), ss("열2"), ss("열3"))
    )
    r.append(
        '<row r="2" spans="1:12"><c r="B2" s="5"><f>SUM(B3:B5)</f><v>60</v></c>'
        '<c r="D2"><f t="array" ref="D2:D4">B3:B5*10</f><v>100</v></c><c r="E2" s="4"/><c r="F2" s="4"/>'
        '<c r="G2" t="s"><v>%d</v></c><c r="H2" s="7"/><c r="J2"><v>1</v></c><c r="K2"><v>2</v></c>'
        '<c r="L2"><v>3</v></c></row>' % ss("기존")
    )
    r.append(
        '<row r="3" spans="1:12"><c r="B3"><v>10</v></c><c r="C3"><f t="shared" ref="C3:C5" si="0">B3*2</f><v>20</v></c>'
        '<c r="D3"><v>200</v></c><c r="E3" s="4"/><c r="F3" s="4"/><c r="J3"><v>4</v></c><c r="K3"><v>5</v></c>'
        '<c r="L3"><v>6</v></c></row>'
    )
    r.append(
        '<row r="4" spans="1:12"><c r="B4"><v>20</v></c><c r="C4"><f t="shared" si="0"/><v>40</v></c>'
        '<c r="D4"><v>300</v></c><c r="J4"><v>7</v></c><c r="K4"><v>8</v></c><c r="L4"><v>9</v></c></row>'
    )
    r.append('<row r="5" spans="1:3"><c r="B5"><v>30</v></c><c r="C5"><f t="shared" si="0"/><v>60</v></c></row>')
    r.append('<row r="7" spans="1:1" s="9" customFormat="1"><c r="A7" s="9" t="s"><v>%d</v></c></row>' % ss("서식 있는 행"))
    return (
        HEAD
        + '<worksheet xmlns="%s" xmlns:r="%s"><dimension ref="A1:L7"/><sheetViews><sheetView workbookViewId="0"/>'
        '</sheetViews><sheetFormatPr defaultRowHeight="16.5"/>' % (MAIN, REL)
        + "<sheetData>" + "".join(r) + "</sheetData>"
        '<mergeCells count="1"><mergeCell ref="E2:F3"/></mergeCells>'
        '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
        '<tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>'
    )


def summary(ss, sums):
    avg = sum(sums.values()) / len(sums)
    return (
        HEAD
        + '<worksheet xmlns="%s" xmlns:r="%s"><dimension ref="A1:B2"/><sheetViews><sheetView workbookViewId="0"/>'
        '</sheetViews><sheetFormatPr defaultRowHeight="16.5"/><sheetData>' % (MAIN, REL)
        + '<row r="1"><c r="A1" t="s"><v>%d</v></c><c r="B1"><f>COUNTA(명단!AB2:AB136)</f><v>0</v></c></row>'
        % ss("응답 수")
        + '<row r="2"><c r="A2" t="s"><v>%d</v></c><c r="B2" s="5"><f>AVERAGE(명단!AA2:AA136)</f><v>%r</v></c></row>'
        % (ss("평균 합계"), avg)
        + '</sheetData><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
        '<drawing r:id="rId1"/></worksheet>'
    )


HIDDEN = (
    HEAD
    + '<worksheet xmlns="%s"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>' % MAIN
)

TABLE = (
    HEAD
    + '<table xmlns="%s" id="1" name="표1" displayName="표1" ref="J1:L4" totalsRowShown="0"><autoFilter ref="J1:L4"/>'
    '<tableColumns count="3"><tableColumn id="1" name="열1"/><tableColumn id="2" name="열2"/>'
    '<tableColumn id="3" name="열3"/></tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0"'
    ' showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>' % MAIN
)

COMMENTS = (
    HEAD
    + '<comments xmlns="%s"><authors><author>가족</author></authors><commentList><comment ref="A1" authorId="0">'
    "<text><r><t>이름은 반 명단 순서예요.</t></r></text></comment></commentList></comments>" % MAIN
)

VML = (
    '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"'
    ' xmlns:x="urn:schemas-microsoft-com:office:excel">\r\n <o:shapelayout v:ext="edit">\r\n  <o:idmap v:ext="edit"'
    ' data="1"/>\r\n </o:shapelayout><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202"'
    ' path="m,l,21600r21600,l21600,xe">\r\n  <v:stroke joinstyle="miter"/>\r\n  <v:path gradientshapeok="t"'
    ' o:connecttype="rect"/>\r\n </v:shapetype><v:shape id="_x0000_s1025" type="#_x0000_t202"'
    ' style="position:absolute;margin-left:59.25pt;margin-top:1.5pt;width:108pt;height:59.25pt;z-index:1;'
    'visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto">\r\n  <v:fill color2="#ffffe1"/>\r\n'
    '  <v:shadow on="t" color="black" obscured="t"/>\r\n  <v:path o:connecttype="none"/>\r\n'
    '  <v:textbox style="mso-direction-alt:auto"><div style="text-align:left"></div></v:textbox>\r\n'
    '  <x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:AutoFill>False</x:AutoFill>'
    "<x:Row>0</x:Row><x:Column>0</x:Column></x:ClientData>\r\n </v:shape></xml>"
)

CHART = (
    HEAD
    + '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"'
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="%s"><c:roundedCorners val="0"/>'
    '<c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/>'
    '<c:grouping val="clustered"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/>'
    "<c:val><c:numRef><c:f>명단!$B$2:$B$11</c:f></c:numRef></c:val></c:ser>"
    '<c:axId val="10"/><c:axId val="20"/></c:barChart><c:catAx><c:axId val="10"/><c:scaling><c:orientation'
    ' val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="20"/></c:catAx><c:valAx>'
    '<c:axId val="20"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>'
    '<c:crossAx val="10"/></c:valAx></c:plotArea><c:plotVisOnly val="1"/></c:chart></c:chartSpace>' % REL
)

DRAWING = (
    HEAD
    + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"'
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:twoCellAnchor><xdr:from><xdr:col>3'
    "</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to>"
    "<xdr:col>10</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>16</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>"
    '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="차트 1"/><xdr:cNvGraphicFramePr/>'
    '</xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic>'
    '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart'
    ' xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="%s" r:id="rId1"/>'
    "</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>" % REL
)


def calc_chain():
    cells = ['<c r="AA2" i="1"/>'] + ['<c r="AA%d"/>' % n for n in range(3, 137)]
    cells += ['<c r="B2" i="2"/>', '<c r="C3"/>', '<c r="C4"/>', '<c r="C5"/>', '<c r="D2" a="1"/>']
    cells += ['<c r="B1" i="3"/>', '<c r="B2"/>']
    return HEAD + '<calcChain xmlns="%s">%s</calcChain>' % (MAIN, "".join(cells))


def fill_form():
    ss = Strings()
    sheet1, sums = roster(ss)
    sheet2 = form(ss)
    sheet3 = summary(ss, sums)
    workbook = (
        HEAD
        + '<workbook xmlns="%s" xmlns:r="%s" xmlns:mc="%s" mc:Ignorable="x15 xr" xmlns:x15="%s" xmlns:xr="%s">'
        % (MAIN, REL, MC, X15, XR)
        + '<fileVersion appName="xl" lastEdited="7" lowestEdited="7" rupBuild="27328"/>'
        '<workbookPr defaultThemeVersion="166925"/><bookViews><workbookView xWindow="0" yWindow="0"'
        ' windowWidth="28800" windowHeight="12300"/></bookViews><sheets><sheet name="명단" sheetId="1" r:id="rId1"/>'
        '<sheet name="양식" sheetId="2" r:id="rId2"/><sheet name="요약" sheetId="3" r:id="rId3"/>'
        '<sheet name="숨김" sheetId="4" state="hidden" r:id="rId4"/></sheets><definedNames>'
        '<definedName name="입력칸">명단!$AB$2:$BC$136</definedName></definedNames><calcPr calcId="191029"/>'
        '<extLst><ext uri="{140A7094-0E35-4892-8432-C4D2E57EDEB5}"><x15:workbookPr chartTrackingRefBase="1"/>'
        "</ext></extLst></workbook>"
    )
    wb_rels = rels(
        [
            ("rId1", REL + "/worksheet", "worksheets/sheet1.xml"),
            ("rId2", REL + "/worksheet", "worksheets/sheet2.xml"),
            ("rId3", REL + "/worksheet", "worksheets/sheet3.xml"),
            ("rId4", REL + "/worksheet", "worksheets/sheet4.xml"),
            ("rId5", REL + "/styles", "styles.xml"),
            ("rId6", REL + "/sharedStrings", "sharedStrings.xml"),
            ("rId7", REL + "/calcChain", "calcChain.xml"),
        ]
    )
    ct = types(
        [
            ("/xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"),
            ("/xl/worksheets/sheet1.xml", CT_SHEET),
            ("/xl/worksheets/sheet2.xml", CT_SHEET),
            ("/xl/worksheets/sheet3.xml", CT_SHEET),
            ("/xl/worksheets/sheet4.xml", CT_SHEET),
            ("/xl/styles.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"),
            ("/xl/sharedStrings.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"),
            ("/xl/calcChain.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"),
            ("/xl/comments1.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"),
            ("/xl/tables/table1.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"),
            ("/xl/drawings/drawing1.xml", "application/vnd.openxmlformats-officedocument.drawing+xml"),
            ("/xl/charts/chart1.xml", "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"),
            ("/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"),
            ("/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"),
        ],
        [("vml", "application/vnd.openxmlformats-officedocument.vmlDrawing")],
    )
    write(
        "fill-form.xlsx",
        [
            ("[Content_Types].xml", ct),
            (
                "_rels/.rels",
                rels(
                    [
                        ("rId3", REL + "/extended-properties", "docProps/app.xml"),
                        ("rId2", PKG + "/metadata/core-properties", "docProps/core.xml"),
                        ("rId1", REL + "/officeDocument", "xl/workbook.xml"),
                    ]
                ),
            ),
            ("docProps/app.xml", APP),
            ("docProps/core.xml", CORE),
            ("xl/workbook.xml", workbook),
            ("xl/_rels/workbook.xml.rels", wb_rels),
            ("xl/worksheets/sheet1.xml", sheet1),
            ("xl/worksheets/sheet2.xml", sheet2),
            ("xl/worksheets/sheet3.xml", sheet3),
            ("xl/worksheets/sheet4.xml", HIDDEN),
            (
                "xl/worksheets/_rels/sheet1.xml.rels",
                rels(
                    [
                        ("rId1", REL + "/vmlDrawing", "../drawings/vmlDrawing1.vml"),
                        ("rId2", REL + "/comments", "../comments1.xml"),
                    ]
                ),
            ),
            ("xl/worksheets/_rels/sheet2.xml.rels", rels([("rId1", REL + "/table", "../tables/table1.xml")])),
            ("xl/worksheets/_rels/sheet3.xml.rels", rels([("rId1", REL + "/drawing", "../drawings/drawing1.xml")])),
            ("xl/drawings/_rels/drawing1.xml.rels", rels([("rId1", REL + "/chart", "../charts/chart1.xml")])),
            ("xl/tables/table1.xml", TABLE),
            ("xl/comments1.xml", COMMENTS),
            ("xl/drawings/vmlDrawing1.vml", VML),
            ("xl/drawings/drawing1.xml", DRAWING),
            ("xl/charts/chart1.xml", CHART),
            ("xl/styles.xml", STYLES),
            ("xl/sharedStrings.xml", ss.xml()),
            ("xl/calcChain.xml", calc_chain()),
        ],
    )


def fill_variants():
    sheet1 = (
        "﻿"
        + HEAD
        + '<x:worksheet xmlns:x="%s" xmlns:r="%s">\r\n' % (MAIN, REL)
        + '  <x:cols><x:col min="3" max="3" width="9" style="1" customWidth="1"/></x:cols>\r\n'
        "  <x:sheetData>\r\n"
        '    <x:row r="1">\r\n'
        '      <x:c t="inlineStr"><x:is><x:t>첫 칸</x:t></x:is></x:c>\r\n'
        "      <x:c><x:v>2</x:v></x:c>\r\n"
        '      <x:c r="E1"><x:v>5</x:v></x:c>\r\n'
        "    </x:row>\r\n"
        '    <x:row r="3"/>\r\n'
        '    <x:row r="4">\r\n'
        '      <x:c r="A4"><x:v>1</x:v></x:c>\r\n'
        '      <x:extLst><x:ext uri="{00000000-0000-4000-8000-000000000329}"/></x:extLst>\r\n'
        "    </x:row>\r\n"
        "  </x:sheetData>\r\n"
        "</x:worksheet>\r\n"
    )
    sheet2 = HEAD + '<worksheet xmlns="%s"><sheetData/></worksheet>' % MAIN
    workbook = (
        HEAD
        + '<workbook xmlns="%s" xmlns:r="%s" xmlns:x15="%s"><sheets><sheet name="변형" sheetId="1" r:id="rId1"/>'
        '<sheet name="빈 시트" sheetId="2" r:id="rId2"/></sheets><extLst><ext uri="{140A7094-0E35-4892-8432-C4D2E57EDEB5}">'
        '<x15:workbookPr chartTrackingRefBase="1"/></ext></extLst></workbook>' % (MAIN, REL, X15)
    )
    styles = (
        HEAD
        + '<styleSheet xmlns="%s"><fonts count="1"><font><sz val="11"/><name val="맑은 고딕"/></font></fonts>'
        '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/></patternFill></fill></fills>'
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
        '<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/></cellXfs></styleSheet>' % MAIN
    )
    write(
        "fill-variants.xlsx",
        [
            (
                "[Content_Types].xml",
                types(
                    [
                        ("/xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"),
                        ("/xl/worksheets/sheet1.xml", CT_SHEET),
                        ("/xl/worksheets/sheet2.xml", CT_SHEET),
                        ("/xl/styles.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"),
                    ]
                ),
            ),
            ("_rels/.rels", rels([("rId1", REL + "/officeDocument", "xl/workbook.xml")])),
            ("xl/workbook.xml", workbook),
            (
                "xl/_rels/workbook.xml.rels",
                rels(
                    [
                        ("rId1", REL + "/worksheet", "worksheets/sheet1.xml"),
                        ("rId2", REL + "/worksheet", "/xl/worksheets/sheet2.xml"),
                        ("rId3", REL + "/styles", "styles.xml"),
                    ]
                ),
            ),
            ("xl/worksheets/sheet1.xml", sheet1),
            ("xl/worksheets/sheet2.xml", sheet2),
            ("xl/styles.xml", styles),
        ],
    )


if __name__ == "__main__":
    fill_form()
    fill_variants()
