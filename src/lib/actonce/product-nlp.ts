/**
 * Universal, domain-agnostic product identification engine.
 *
 * Uses syntactic noun-phrase head extraction, morphological lemmatization,
 * model/brand/unit stripping, and a general semantic concept graph to identify
 * the core product category for any item description—without hardcoding
 * category-specific `if (includes(...))` rules.
 */

export type ProductClassification = {
  coreProduct: string;
  headNoun: string;
  modifiers: string[];
  confidence: number;
  method: "ontology" | "head-noun" | "uncertain";
};

// Universal commerce, transaction, and descriptor words that modify or wrap a
// product but are never the core product itself.
const TRANSACTION_STOPWORDS = new Set([
  "buy", "purchase", "order", "payment", "pay", "paid", "invoice", "bill",
  "receipt", "booking", "subscription", "fee", "charge", "cost", "price",
  "item", "product", "goods", "merchandise", "stuff", "thing", "unit", "piece",
  "pcs", "pack", "set", "kit", "combo", "bundle", "box", "carton", "pair",
  "new", "used", "refurbished", "original", "genuine", "authentic", "official",
  "edition", "series", "version", "gen", "generation", "model", "make",
  "pro", "max", "plus", "ultra", "mini", "air", "lite", "standard", "basic",
  "deluxe", "premium", "classic", "super", "mega", "eco", "smart", "digital",
  "automatic", "auto", "manual", "portable", "compact", "heavy", "light",
  "wireless", "wired", "bluetooth", "electric", "electronic", "rechargeable",
  "for", "with", "without", "and", "or", "the", "a", "an", "of", "in", "on",
  "to", "from", "by", "at", "per",
]);

const ATTRIBUTE_MODIFIERS = new Set([
  // Colors
  "black", "white", "red", "blue", "green", "yellow", "orange", "purple",
  "pink", "brown", "grey", "gray", "silver", "gold", "beige", "navy", "maroon",
  // Materials
  "wooden", "wood", "plastic", "metal", "steel", "stainless", "iron", "copper",
  "aluminum", "aluminium", "cotton", "silk", "leather", "glass", "ceramic",
  "rubber", "silicone", "paper", "cardboard", "bamboo", "foam", "fabric",
  // Sizes / qualities
  "small", "medium", "large", "xl", "xxl", "big", "tiny", "tall", "short",
  "long", "wide", "slim", "thin", "thick", "fresh", "organic", "natural",
  "pure", "instant", "frozen", "dried", "hot", "cold", "warm", "cool",
]);

// Known brand / model-line identifiers that precede a product noun.
// Note: unseen brands are also handled structurally by head-noun extraction.
const KNOWN_BRANDS_AND_MODELS = new Set([
  "dell", "inspiron", "xps", "latitude", "vostro", "alienware",
  "lenovo", "thinkpad", "ideapad", "yoga", "legion",
  "hp", "pavilion", "envy", "spectre", "elitebook", "victus",
  "asus", "zenbook", "vivobook", "rog", "tuf",
  "acer", "aspire", "predator", "nitro", "swift",
  "apple", "macbook", "iphone", "ipad", "airpods", "imac",
  "samsung", "galaxy", "lg", "sony", "bravia", "wh", "wf",
  "philips", "bosch", "panasonic", "whirlpool", "siemens", "dyson",
  "nike", "adidas", "puma", "reebok", "asics", "skechers", "converse", "vans",
  "canon", "epson", "brother", "xerox", "logitech", "razer", "corsair",
  "dove", "lux", "nivea", "pears", "dettol", "lifebuoy", "himalaya",
  "amul", "nestle", "britannia", "tata", "mahindra", "maruti", "suzuki",
  "honda", "yamaha", "bajaj", "hero", "tvs", "toyota", "hyundai", "kia",
  "ikea", "godrej", "prestige", "bajaj", "havells", "mi", "xiaomi", "redmi",
  "oneplus", "realme", "oppo", "vivo", "nothing", "pixel", "google", "microsoft",
  "surface", "kindle", "amazon", "bose", "jbl", "sennheiser", "boat",
]);

// General semantic concept taxonomy mapping surface terms/compounds to canonical concepts.
// Unlisted categories fall back seamlessly to syntactic head-noun extraction.
const CONCEPT_ONTOLOGY: Array<[RegExp, string]> = [
  [/\b(laptops?|notebooks?|ultrabooks?|chromebooks?|macbooks?|thinkpads?|ideapads?)\b/, "laptop"],
  [/\b(smartphones?|mobile phones?|cell phones?|iphones?|galaxy|phones?)\b/, "smartphone"],
  [/\b(earbuds?|airpods?|tws|in ear)\b/, "earbuds"],
  [/\b(headphones?|headsets?)\b/, "headphones"],
  [/\b(soaps?|beauty bars?|bathing bars?|body bars?)\b/, "soap"],
  [/\b(shoes?|sneakers?|trainers?|footwear|boots?|loafers?|sandals?)\b/, "shoes"],
  [/\b(printers?|inkjets?|laserjets?)\b/, "printer"],
  [/\b(mixer grinders?|food processors?|blenders?)\b/, "mixer grinder"],
  [/\b(motorcycles?|motorbikes?|scooters?|bikes?)\b/, "motorcycle"],
  [/\b(cars?|sedans?|suvs?|hatchbacks?|automobiles?)\b/, "car"],
  [/\b(tables?|desks?)\b/, "table"],
  [/\b(chairs?|armchairs?|stools?|recliners?)\b/, "chair"],
  [/\b(rice|basmati)\b/, "rice"],
  [/\b(butter|margarine)\b/, "butter"],
  [/\b(tablets?|ipads?)\b/, "tablet"],
  [/\b(monitors?|displays?)\b/, "monitor"],
  [/\b(televisions?|tvs?)\b/, "television"],
  [/\b(watches?|smartwatches?|wristwatches?)\b/, "watch"],
  [/\b(bags?|backpacks?|rucksacks?|handbags?|totes?|suitcases?|luggage)\b/, "bag"],
  [/\b(chargers?|adapters?|powerbanks?|power banks?)\b/, "charger"],
  [/\b(cases?|covers?|sleeves?)\b/, "case"],
];

const PLURAL_KEEP = new Set([
  "wireless", "glass", "brass", "grass", "pass", "dress", "mattress",
  "headphones", "earbuds", "shoes", "glasses", "scissors", "jeans", "trousers",
]);

/** Universal English singularization for noun tokens. */
export function lemmatizeToken(token: string): string {
  if (token.length <= 3 || PLURAL_KEEP.has(token)) return token;
  if (token.endsWith("ies") && token.length > 4) return token.slice(0, -3) + "y";
  if (token.endsWith("ves") && token.length > 4) return token.slice(0, -3) + "f";
  if (/(ches|shes|xes|zes|sses)$/.test(token)) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us")) {
    return token.slice(0, -1);
  }
  return token;
}

/** Remove trailing prepositional / purpose clauses like "for office" or "with bag". */
function stripTrailingClauses(tokens: string[]): string[] {
  const preps = new Set(["for", "with", "without", "in", "on", "from", "by", "to"]);
  const idx = tokens.findIndex((t, i) => i > 0 && preps.has(t));
  return idx > 0 ? tokens.slice(0, idx) : tokens;
}

/** Check if a token is a unit, quantity, or alphanumeric model code (e.g. "17", "500ml", "x15"). */
function isModelOrUnitToken(token: string): boolean {
  if (/^\d+(\.\d+)?$/.test(token)) return true;
  if (/^\d+(\.\d+)?(kg|g|mg|ml|l|gb|tb|mb|kb|cm|mm|m|in|inch|oz|lb|w|v|mah|hz|k)$/.test(token)) {
    return true;
  }
  // Mixed letters + digits like "x15", "s24", "v2", "a55", "13th"
  if (/^(?=.*\d)(?=.*[a-z])[a-z0-9]+$/.test(token)) return true;
  // Single stray character
  if (token.length === 1) return true;
  return false;
}

/**
 * Classify any product description into its core product category.
 * Distinguishes head nouns ("Laptop" vs "Laptop Bag") and handles unseen items.
 */
export function classifyProduct(description: string): ProductClassification {
  const normalized = description
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) {
    return { coreProduct: "", headNoun: "", modifiers: [], confidence: 0, method: "uncertain" };
  }

  const rawTokens = normalized.split(" ").filter(Boolean);
  const clauseTokens = stripTrailingClauses(rawTokens);

  const filteredTokens = clauseTokens
    .filter((t) => !isModelOrUnitToken(t))
    .filter((t) => !TRANSACTION_STOPWORDS.has(t))
    .filter((t) => !ATTRIBUTE_MODIFIERS.has(t))
    .filter((t) => !KNOWN_BRANDS_AND_MODELS.has(t));

  if (filteredTokens.length === 0) {
    // Fallback: maybe the brand itself was a famous product line (e.g. "iPhone 17", "AirPods", "ThinkPad")
    const brandFallback = clauseTokens.filter(
      (t) => !isModelOrUnitToken(t) && !TRANSACTION_STOPWORDS.has(t),
    );
    const joinedBrand = brandFallback.join(" ");
    for (const [pattern, concept] of CONCEPT_ONTOLOGY) {
      if (pattern.test(joinedBrand)) {
        return {
          coreProduct: concept,
          headNoun: concept,
          modifiers: [],
          confidence: 0.9,
          method: "ontology",
        };
      }
    }
    return {
      coreProduct: "",
      headNoun: "",
      modifiers: [],
      confidence: 0.2,
      method: "uncertain",
    };
  }

  // Syntactic head noun in English noun phrases is the rightmost noun token.
  const lemmatized = filteredTokens.map(lemmatizeToken);
  const headNoun = lemmatized[lemmatized.length - 1];
  const modifiers = lemmatized.slice(0, -1);

  // Check ontology against the syntactic headNoun FIRST so "Laptop Bag" matches "bag"
  // rather than its modifier "laptop"; only check 2-word compoundTail if headNoun didn't match.
  for (const [pattern, concept] of CONCEPT_ONTOLOGY) {
    if (pattern.test(headNoun)) {
      return {
        coreProduct: concept,
        headNoun,
        modifiers,
        confidence: 0.95,
        method: "ontology",
      };
    }
  }

  const compoundTail =
    lemmatized.length >= 2 ? `${lemmatized[lemmatized.length - 2]} ${headNoun}` : headNoun;

  for (const [pattern, concept] of CONCEPT_ONTOLOGY) {
    if (pattern.test(compoundTail)) {
      return {
        coreProduct: concept,
        headNoun,
        modifiers,
        confidence: 0.95,
        method: "ontology",
      };
    }
  }

  // Dynamic unseen product: use the extracted syntactic head noun.
  // Confidence is high when we have a clean alphabetic noun >= 3 chars.
  const isCleanNoun = /^[a-z]{3,}$/.test(headNoun);
  if (!isCleanNoun) {
    return {
      coreProduct: headNoun,
      headNoun,
      modifiers,
      confidence: 0.4,
      method: "uncertain",
    };
  }

  return {
    coreProduct: headNoun,
    headNoun,
    modifiers,
    confidence: 0.82,
    method: "head-noun",
  };
}
