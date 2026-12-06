"use strict";

class ResearchSelectionError extends Error {}

// Recognize the verified display name only in a source credit immediately
// before a dollar-unit heading, with literal boundaries before decoding.
// Only the address scan sees a separator at this @. Keep all other text in scope.
const sourceLabelAt = /((?:^|[|;]|[.!?](?=[ \t]))[ \t]*Source[ \t]+CLSA[ \t]+evalu)@(?=tor\. (?:US|HK)\$(?:m|bn)(?=$|[ \t|]))/gm;
const contactAddress = /[\w.!#$%&'*+/=?^_`{|}~-]{1,128}\s*(?:@|\[at\]|\(at\))\s*[\w-]+(?:\s*(?:\.|\[dot\]|\(dot\))\s*[\w-]+)+/iu;
const phone = /(?:\b(?:tel(?:ephone)?|mob(?:ile)?|phone|fax|cell)|โทร(?:ศัพท์)?)\s*[.:=：-]?\s*\+?\(?\d[\d ().-]{5,}\d|(?:^|[^\w])\+\d{1,3}[ (.-]+\d{1,4}[ ).-]+\d{2,4}[ .-]+\d{2,5}\b/iu;
// Require a field/notice context. Ordinary economic statements such as
// "dividends distributed to shareholders" or "technology licensed to OEMs" remain eligible.
const fieldSeparator = /[\n|;]|(?<=[.!?])\s+/u;
// A contact heading may continue with a qualifier, formatting or delimiter.
// Require a token boundary so words like "contactless" do not count.
const contactField = /^(?:(?:analyst|author|contact|recipient)[ \t_-]+)?(?:e[ \t-]?mail|contacts?|phone|telephone|mobile|fax|อีเมล|ข้อมูลติดต่อ|ช่องทางติดต่อ)(?=$|[\s\p{P}=\x60])/iu;
// Recognize only anonymous grammatical subjects of these notices. A named or
// ambiguous addressee still requires selection, including in a financial table.
const genericAudience = /^(?:(?:this (?:report|copy|document) (?:is |was )?)?for (?:the )?exclusive use of (?:institutional|professional) investors(?: only)?|(?:จัดทำเฉพาะ)?สำหรับ(?:ผู้ลงทุน|นักลงทุน)สถาบันเท่านั้น)\s*[.!。]?\s*$/iu;
const anonymousBusinessField = /^(?:licensed to third parties(?:\s*[:：.]|\s+(?:its|their|the)\s+|\s*$)|distributed to\s*[:：]\s*(?:shareholders|unitholders)\s*[.]?\s*$)/iu;
const privateField = /^(?:licensed\s+(?:to|recipient)\b|(?:this (?:report|copy|document) (?:is |was )?)?(?:prepared exclusively for|for (?:the )?exclusive use of|distributed exclusively to)\b|(?:authori[sz]ed (?:user|recipient)|distributed to|contact directory|analyst contacts?|(?:personalized )?watermark|recipient(?: name| email| id)?)\s*[:=：]|(?:ผู้รับเอกสาร|ผู้มีสิทธิ์ในเอกสาร|จัดทำเฉพาะสำหรับ)\s*[:：]?)/iu;
function hasPrivateField(text) {
  return text.split(fieldSeparator).some(part => {
    const field = part.trim().replace(/^[#*>-]+\s*/u, "");
    return privateField.test(field) && !genericAudience.test(field) && !anonymousBusinessField.test(field);
  });
}
const excludedKey = /^(?:(?:(?:analyst|author)(?:contact)?|contact)(?:email|phone|mobile|directory|telephone)|(?:licensed|authorized|authorised|distribution)?recipient(?:name|email|id)?|(?:personalized|distribution)?watermark(?:text|id)?|licensedto|licenseholder(?:name|email|id)?|contactdirectory)$/i;

function categoryFor(value, addressView) {
  const normalized = value.normalize("NFKC");
  // A contact header can precede the value in another line or table cell.
  // Check the full text here, including when called on decoded input.
  const contactContext = addressView !== value && normalized.split(fieldSeparator).some(part =>
    contactField.test(part.trim().replace(/^(?:[#*>_\x60-][ \t]*)+/u, "")));
  const addresses = addressView === value || contactContext ? normalized : addressView.normalize("NFKC");
  if ((/(?:@|\[at\]|\(at\))/i.test(addresses) && contactAddress.test(addresses)) || phone.test(normalized) || /(?:\(\d{3}\)\s*|\b\d{3}-)\d{3}[- ]\d{4}\b/.test(normalized)) return "analyst_contact";
  if (hasPrivateField(normalized)) return "recipient_or_distribution";
  // Match keys inside YAML, Markdown metadata and personalized URL parameters as well.
  for (const match of normalized.matchAll(/(?:^|[?&\s"'|{])([\w-]{3,60})\s*["']?\s*[:=]/gm)) {
    if (excludedKey.test(match[1].replace(/[_-]/g, ""))) return "excluded_field";
  }
}

function refuse(category) {
  throw new ResearchSelectionError("RESEARCH_SELECTION_REQUIRED (" + category + "). Resubmit the permitted investment material with unnecessary private fields omitted.");
}

// A literal percentage in a table must not hide an encoded contact elsewhere
// when a source label is accepted. Treat undecodable octets as ambiguous.
function decodeTable(text) {
  return decodeURIComponent(text.replace(/%(?![\da-f]{2})/gi, "%25"));
}

/** Validate the admitted payload before any journal, queue, lookup or derived link.
 * A clean result is not proof that free prose is semantically free of private data. */
function assertResearchSelection(value) {
  if (typeof value === "string") {
    const addressView = value.replace(sourceLabelAt, "$1 ");
    const category = categoryFor(value, addressView);
    if (category) refuse(category);
    if (/%[0-9a-f]{2}/i.test(value)) {
      try {
        const decoded = addressView === value ? decodeURIComponent(value) : decodeTable(value);
        const decodedCategory = categoryFor(decoded, addressView === value ? decoded : decodeTable(addressView));
        if (decodedCategory) refuse(decodedCategory);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        if (addressView !== value) refuse("analyst_contact");
      }
    }
  } else if (Array.isArray(value)) {
    value.forEach(assertResearchSelection);
  } else if (value && typeof value === "object") {
    for (const [key, field] of Object.entries(value)) {
      if (excludedKey.test(key.replace(/[_-]/g, ""))) refuse("excluded_field");
      assertResearchSelection(field);
    }
  }
}

module.exports = {assertResearchSelection, refuse, ResearchSelectionError};
