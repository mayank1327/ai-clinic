import { numericTests } from "./observation-vocabulary";

const knownUnits = new Set([...numericTests.values(), "[iU]/L", "mL/min", "{nominal}", "ratio"]);
const enzymeTests = new Set(["1742-6", "1920-8", "6768-6"]);

// Multiplication is done with PostgreSQL NUMERIC, never a floating-point result.
export function measurementUnit(code: string, unit: string) {
  const target = numericTests.get(code);
  if (!unit || !knownUnits.has(unit)) return { source: null, target: null, factor: null };
  if (target === unit) return { source: unit, target, factor: 1 };
  if (code === "10834-0" && unit === "g/dL") return { source: unit, target, factor: 10 };

  // UCUM distinguishes [iU] from U. Absolute and indexed GFR also cannot be merged.
  if (target === undefined || (target === null && unit === "{nominal}") ||
      (enzymeTests.has(code) && unit === "[iU]/L") ||
      (code === "33914-3" && unit === "mL/min")) {
    return { source: unit, target: null, factor: null };
  }
  return null;
}
