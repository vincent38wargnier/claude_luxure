/**
 * What the Codex model picker offers. The account's catalog lists every minor
 * version and sibling family (Sol, Terra, Luna…); the picker keeps only the two
 * Astra choices that matter here: the first GPT-6 Astra (6.0) and the newest
 * Astra the account is offered. "Newest" is computed from the live catalog, so
 * the next Astra release takes that slot on its own once the CLI is offered it.
 */

export interface CodexModelOption {
  id: string;
  label: string;
}

/** The pinned baseline: the original GPT-6 Astra. */
export const ASTRA_BASELINE_ID = "gpt-6-astra";

const ASTRA_ID = /^gpt-(\d+)(?:\.(\d+))?-astra$/i;

/** `gpt-6-astra` → [6, 0], `gpt-6.3-astra` → [6, 3]; undefined for non-Astra ids. */
export function astraVersion(id: string): [number, number] | undefined {
  const m = ASTRA_ID.exec(id);
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : undefined;
}

function astraLabel([major, minor]: [number, number]): string {
  return `Astra ${major}.${minor}`;
}

/**
 * Picker options for one conversation, from the account's full model list.
 * A conversation pinned to a model outside the two choices keeps it listed, so
 * the picker always names what the conversation really runs. A catalog with no
 * Astra at all (another plan) is returned unchanged rather than emptied.
 */
export function codexPickerOptions(
  all: CodexModelOption[],
  current?: string
): CodexModelOption[] {
  const astras = all
    .map((m) => ({ m, v: astraVersion(m.id) }))
    .filter((x): x is { m: CodexModelOption; v: [number, number] } => !!x.v)
    .sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1]);
  if (astras.length === 0) {
    return all;
  }

  const latest = astras[0];
  const options: CodexModelOption[] = [
    { id: latest.m.id, label: `${astraLabel(latest.v)} · latest` },
  ];
  const baseline = astras.find((x) => x.m.id === ASTRA_BASELINE_ID);
  if (baseline && baseline.m.id !== latest.m.id) {
    options.push({ id: baseline.m.id, label: astraLabel(baseline.v) });
  }

  if (current && !options.some((o) => o.id === current)) {
    const version = astraVersion(current);
    const known = all.find((m) => m.id === current);
    options.push({
      id: current,
      label: version ? astraLabel(version) : known?.label ?? current,
    });
  }
  return options;
}
