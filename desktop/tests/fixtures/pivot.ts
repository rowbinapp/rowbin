/**
 * A small, deterministic Excel file with a worksheet pivot, cache, cached
 * records, two source rows and an unrelated custom part. Keeping the XML
 * here makes a dropped relationship easy to identify in a failing test.
 */
import { writeFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";

const data = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const opc = "http://schemas.openxmlformats.org/package/2006";
const types = {
  "workbook.xml": "sheet.main",
  "worksheets/sheet1.xml": "worksheet",
  "pivotCache/pivotCacheDefinition1.xml": "pivotCacheDefinition",
  "pivotCache/pivotCacheRecords1.xml": "pivotCacheRecords",
  "pivotTables/pivotTable1.xml": "pivotTable",
};
const links = (...items: [string, string][]) => `<Relationships xmlns="${opc}/relationships">
  ${items.map(([type, target], index) => `<Relationship Id="rId${index + 1}" Type="${rel}/${type}" Target="${target}"/>`).join("\n")}
</Relationships>`;

export function pivotFixture() {
  const xml: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="${opc}/content-types">
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      ${Object.entries(types)
        .map(
          ([key, value]) =>
            `<Override PartName="/xl/${key}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${value}+xml"/>`,
        )
        .join("\n")}
    </Types>`,
    "_rels/.rels": links(["officeDocument", "xl/workbook.xml"]),
    "customXml/item1.xml": '<extra xmlns="urn:rowbin:tests">retained</extra>',
    "xl/workbook.xml": `<workbook xmlns="${data}" xmlns:r="${rel}">
      <sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets>
      <pivotCaches><pivotCache cacheId="1" r:id="rId2"/></pivotCaches>
    </workbook>`,
    "xl/_rels/workbook.xml.rels": links(
      ["worksheet", "worksheets/sheet1.xml"],
      ["pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml"],
      ["customXml", "../customXml/item1.xml"],
    ),
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${data}" xmlns:r="${rel}">
      <sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>City</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c>
          <c r="D1" t="inlineStr"><is><t>Sum of Amount</t></is></c></row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>London</t></is></c><c r="B2"><v>10</v></c><c r="D2"><v>30</v></c></row>
        <row r="3"><c r="A3" t="inlineStr"><is><t>Paris</t></is></c><c r="B3"><v>20</v></c></row>
      </sheetData>
      <mergeCells count="1"><mergeCell ref="D5:E5"/></mergeCells>
    </worksheet>`,
    "xl/worksheets/_rels/sheet1.xml.rels": links(["pivotTable", "../pivotTables/pivotTable1.xml"]),
    "xl/pivotTables/pivotTable1.xml": `<pivotTableDefinition xmlns="${data}" name="Revenue" cacheId="1" dataCaption="Values">
      <location ref="D1:D2" firstHeaderRow="1" firstDataRow="1" firstDataCol="0"/>
      <pivotFields count="2"><pivotField showAll="0"/><pivotField dataField="1" showAll="0"/></pivotFields>
      <rowItems count="1"><i><x/></i></rowItems><colItems count="1"><i><x/></i></colItems>
      <dataFields count="1"><dataField name="Sum of Amount" fld="1" subtotal="sum"/></dataFields>
    </pivotTableDefinition>`,
    "xl/pivotTables/_rels/pivotTable1.xml.rels": links([
      "pivotCacheDefinition",
      "../pivotCache/pivotCacheDefinition1.xml",
    ]),
    "xl/pivotCache/pivotCacheDefinition1.xml": `<pivotCacheDefinition xmlns="${data}" xmlns:r="${rel}" r:id="rId1" recordCount="2">
      <cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="Sales"/></cacheSource>
      <cacheFields count="2">
        <cacheField name="City"><sharedItems count="2"><s v="London"/><s v="Paris"/></sharedItems></cacheField>
        <cacheField name="Amount"><sharedItems containsSemiMixedTypes="0" containsString="0" containsNumber="1" containsInteger="1" minValue="10" maxValue="20"/></cacheField>
      </cacheFields>
    </pivotCacheDefinition>`,
    "xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels": links([
      "pivotCacheRecords",
      "pivotCacheRecords1.xml",
    ]),
    "xl/pivotCache/pivotCacheRecords1.xml": `<pivotCacheRecords xmlns="${data}" count="2"><r><x v="0"/><n v="10"/></r><r><x v="1"/><n v="20"/></r></pivotCacheRecords>`,
  };
  return zipSync(
    Object.fromEntries(Object.entries(xml).map(([key, value]) => [key, strToU8(value)])),
  );
}

if (import.meta.main) writeFileSync(process.argv[2], pivotFixture());
