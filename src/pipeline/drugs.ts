import { formulations } from "./formulations";

const byCode = new Map(formulations.map(([code, , names]) => [code, names]));
const byLabel = new Map(formulations.map(([, label, names]) => [label.toLowerCase(), names]));
const ingredients = new Set(formulations.flatMap(([, , names]) => names ?? []));

// Accept new strengths of fully recognized oral products. Never match a substring
// or split a concentration like MG/ML into ingredients.
function oralIngredients(label: string) {
  if (label.length > 256) return null;
  const product = label.replace(/^\d{1,3} hr /, "")
    .replace(/ (?:extended release |delayed release )?(?:oral )?(?:tablet|capsule)$/, "");
  const names = [];
  for (const part of product.split("/")) {
    const name = part.trim().replace(/ \d{1,6}(?:\.\d{1,6})? (?:mg|mcg|g)$/, "")
      .replace(/ (?:hydrochloride|hcl)$/, "");
    if (!ingredients.has(name)) return null;
    names.push(name);
  }
  return [...new Set(names)];
}

export function resolveDrug(code: string | null, description: string) {
  const known = code ? byCode.get(code) : undefined;
  if (!description) return { description: null, names: known ?? null };
  const label = description.toLowerCase();
  const names = byLabel.has(label) ? byLabel.get(label)! : oralIngredients(label);
  const safeLabel = byLabel.has(label) || names ? description : null;
  // A conflicting or partially understood label must not inherit a code's ingredients.
  if (known !== undefined && (!known || !names || known.length !== names.length ||
      known.some(name => !names.includes(name)))) {
    return { description: safeLabel, names: null };
  }
  return { description: safeLabel, names };
}
