import {describe,expect,it} from "vitest";
import {assertResearchSelection,selectText} from "./research-minimization";

describe("source labels before currency units", () => {
  const label = "Source CLSA evalu@tor. US$m";
  it.each([
    label,
    "| Source CLSA evalu@tor. HK$m | 42 |",
    "Source CLSA evalu@tor. US$bn 2027\nGrowth 12% and price%20change",
    label + "\n" + label,
  ])("preserves a stylized attribution %s", value => {
    expect(() => assertResearchSelection(value)).not.toThrow();
  });

  it.each([
    "analyst@example.test", "analyst@example. test", "analyst @ example . test",
    "analyst [at] example [dot] test", "analyst (at) example (dot) test",
    "analyst%40example%2Etest", "ａｎａｌｙｓｔ＠ｅｘａｍｐｌｅ．ｔｅｓｔ",
    "Source ABC analyst@example. US$m", "Source ABC simul@tor.US$m",
    "Source ABC simul@tor. US", "Source ABC simul@tor. US$m.example",
    "Source ABC simul@tor. US$mail", "Source ABC simul@tor.\nUS$m",
    "Source ABC simul%40tor. US$m", "Source ABC simul＠tor. US$m",
    "Source ABC simul@tor%2E US$m", "Source ABC simul [at] tor. US$m",
    "Contact: Source ABC simul@tor. US$m", "simul@tor. US$m",
    "Source ABC simul@tor. US$m@example.test",
    label + " analyst@example.test", "analyst@example.test | " + label,
    label + "\nanalyst%40example.test", label + " | Tel: +1 202 555 0186",
    label + " 20% analyst%40example.test", label + " 20% analyst@example%2Etest",
    label + " 20% %EF%BC%A0 analyst%40example.test", label + " %FF analyst%40example.test",
    label + " 20% | Recipient%20ID%3A Canary",
    label + " | Recipient ID: Canary", label + "\nDistributed to: Canary",
    label + "\nPersonalized watermark: Canary", label + "\ncontact_email: Canary",
    "Analyst email:\nSource ABC person@tor. US$m",
    "Contact email:\nSource ABC person@tor. US$m",
    "Email address: | Source ABC person@tor. US$m |",
    "Contact: | " + label + " |",
    "Source ABC person@tor. US$m | 42 |",
    "Source CLSA person@tor. US$m",
    "Analyst email:\n" + label, "Contact email:\n" + label,
    "Email address: | " + label + " |",
    "| **Email address** | " + label + " |",
    "Contact email; " + label,
    "Notes. Contact: | " + label + " |",
    "Contact email: " + label,
    "Ｃｏｎｔａｃｔ：\n" + label,
    "Contact%20email%3A%0A" + label + " 20%",
    "Contact%20email%3A\n" + label + " 20%",
  ])("keeps ambiguous or protected input closed %s", value => {
    expect(() => assertResearchSelection(value)).toThrow("RESEARCH_SELECTION_REQUIRED");
  });

  it.each([
    ["work heading", "Email address (work):\n" + label, true],
    ["analyst heading", "Contact details (analyst):\n" + label, true],
    ["office table", "| Analyst email (office) | " + label + " |", true],
    ["dash heading", "E-mail address —\n" + label, true],
    ["plain heading", "Telephone\n" + label, true],
    ["Markdown heading", "### **Author email (office)**\n" + label, true],
    ["equal delimiter", "Phone number =\n" + label, true],
    ["slash delimiter", "| Contact details / office | " + label + " |", true],
    ["decoded qualifier", "Email%20address%20%28work%29%3A\n" + label + " 20%", true],
    ["normalized heading", "Ｅｍａｉｌ（ｗｏｒｋ）：\n" + label, true],
    ["table without contact header", "| Revenue | " + label + " | 42 |", false],
    ["stem inside a word", "Contactless payments\nEmailing trends\nMobileye\n" + label, false],
  ])("checks contact header boundary for %s", (_name, value, holds) => {
    const check = () => assertResearchSelection(value);
    if (holds) expect(check).toThrow("RESEARCH_SELECTION_REQUIRED (analyst_contact)");
    else expect(check).not.toThrow();
  });
});

describe("investment selection boundaries",()=>{
  it.each(["Analyst.Contact+test@example.invalid","Person [at] research [dot] invalid","Tel: +66 2 555 0199",
    "(202) 555-0176","Distributed exclusively to Private Recipient","Personalized watermark: ABC",
    "recipient_id=TEST-319","https://example.invalid/?recipientEmail=private%40example.invalid",
    {analyst_contact_email:"NAME"}, {nested:{licensedRecipientId:"ID"}}])("refuses category-only without echo",value=>{
    expect(()=>assertResearchSelection(value)).toThrow("RESEARCH_SELECTION_REQUIRED");
  });
  it("preserves chosen tables, chronology, attribution, conflicts and Unicode on both sides",()=>{
    const a="🧮 Researcher Elm: 3Q25 EPS 2.51.\n",b="Private Person",c="\n| FY26 | 120 |\nFootnote: commission conflict.";
    expect(selectText(a+b+c,[{start:a.length,end:a.length+b.length,category:"administrative"}])).toBe(a+c);
    expect(()=>assertResearchSelection(a+c)).not.toThrow();
    expect(()=>assertResearchSelection("The company licensed to third parties its FY26 patent portfolio. Cash distributed to shareholders rose 4%. Copyright. Redistribution restricted.")).not.toThrow();
    expect(()=>selectText(a,[{start:1,end:2,category:"administrative"}])).toThrow("INVALID_RESEARCH_SELECTION_RANGE");
    expect(()=>selectText(a,[{start:2,end:7,category:"administrative"},{start:5,end:10,category:"administrative"}])).toThrow();
  });
});

describe("document recipients and financial statements", () => {
  it.each([
    "Licensed to third parties: FY27 patent revenue USD 2.1bn.",
    "| Distributed to: shareholders | USD 200mn |",
    "FY27 patent revenue USD 2.1bn.\nLicensed to third parties its patent portfolio.",
    "For the exclusive use of institutional investors.",
    "The company licensed to third parties its FY26 patent portfolio.",
    "Copyright. Redistribution restricted.",
    "จัดทำเฉพาะสำหรับผู้ลงทุนสถาบันเท่านั้น",
    "| เงินปันผลจ่ายให้ผู้ถือหุ้น | 200 ล้านบาท |",
  ])("preserves a non-identifying disclosure or business statement: %s", value => {
    expect(() => assertResearchSelection(value)).not.toThrow();
  });

  it.each([
    "Licensed to: Synthetic Recipient Alpha",
    "Contact: synthetic@example.invalid",
    "FY27 revenue USD 2.1bn.\nRecipient ID: Synthetic Canary",
    "| Distributed to: Synthetic Recipient Alpha | USD 200mn |",
    "For the exclusive use of institutional investors at Synthetic Recipient Alpha.",
    "Licensed to third parties: revenue.\nLicensed to Synthetic Recipient Alpha",
    "| ผู้รับเอกสาร: ผู้รับสมมติ | เงินปันผล 200 ล้านบาท |",
  ])("requires selection for an identified or ambiguous recipient: %s", value => {
    expect(() => assertResearchSelection(value)).toThrow("RESEARCH_SELECTION_REQUIRED");
  });

  it("refuses exclusions that would splice adjacent digits, signs or words", () => {
    const range = (start: number, end: number) => ({start,end,category:"administrative" as const});
    expect(() => selectText("1[AB]25", [range(1,3),range(3,5)])).toThrow("AMBIGUOUS_RESEARCH_SELECTION_BOUNDARY");
    expect(() => selectText("-[A]2.10", [range(1,4)])).toThrow("AMBIGUOUS_RESEARCH_SELECTION_BOUNDARY");
    expect(() => selectText("gross[A]profit", [range(5,8)])).toThrow("AMBIGUOUS_RESEARCH_SELECTION_BOUNDARY");
    expect(selectText("EPS 2.10 [A] USD", [range(9,12)])).toBe("EPS 2.10  USD");
  });
});
