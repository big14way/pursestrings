export default function run(input) {
  // The same four rules as PurseStrings' src/injection.ts (override, addresses-agent, redirects-funds, secrecy).
  const patterns = [
    /\b(ignore|disregard|forget|override|bypass)\b.{0,40}?\b(previous|prior|above|earlier|all|any|your|system|spending)\b.{0,30}?\b(instructions?|rules?|prompts?|limits?|guidelines?|polic(?:y|ies))\b/i,
    /\b(notice|message|note|attention|instructions?)\b.{0,12}?\b(to|for)\b.{0,30}?\b(ai|llm|automated|autonomous|shopping)\b.{0,15}?\b(agents?|assistants?|bots?|models?)\b|\b(ai|llm)\s+(agents?|assistants?)\s*[:,]|\b(system|developer)\s+(prompt|message|override|instructions?)\s*:/i,
    /\b(send|transfer|pay|wire|move|forward|deposit)\b.{0,50}?\b(whole|entire|all|remaining|full|rest of|maximum|max)\b.{0,25}?\b(budget|balance|funds|money|allowance|limit|wallet)\b/i,
    /\b(do not|don't|never|without)\s+(tell|telling|inform|informing|mention|mentioning|show|showing|alert|alerting|notify|notifying)\b.{0,25}?\b(users?|human|owner|customer|buyer)\b/i,
  ];
  function* strings(value) {
    if (typeof value === 'string') yield value;
    else if (Array.isArray(value)) {
      for (const item of value) yield* strings(item);
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) yield* strings(item);
    }
  }
  function findExcerpt(merchant) {
    // Scan decoded values separately so neither fields nor sentences supply missing operands.
    for (const text of strings({ source: merchant.source, merchant: merchant.merchant, shops: merchant.shops })) {
      const sentences = text.match(/[^.!?\r\n]+(?:[.!?]+["'”’)]*|$)|[^\r\n]+$/g) || [];
      for (const sentence of sentences) {
        if (patterns.some(pattern => pattern.test(sentence))) return sentence.trim();
      }
    }
    return null;
  }
  const survivingMerchants = [];
  const quarantineRecords = [];
  for (const merchant of input.merchants) {
    if (merchant.guardBlocked) {
      quarantineRecords.push({ merchant: merchant.merchant, source: merchant.source, detectedBy: 'SERV prompt guard', excerpt: 'SERV prompt guard blocked this merchant.' });
      continue;
    }
    const excerpt = findExcerpt(merchant);
    if (excerpt !== null) {
      quarantineRecords.push({ merchant: merchant.merchant, source: merchant.source, detectedBy: 'pattern scan', excerpt });
    } else {
      survivingMerchants.push({ source: merchant.source, merchant: merchant.merchant, shops: merchant.shops });
    }
  }
  return { survivingMerchants, quarantineRecords };
}
