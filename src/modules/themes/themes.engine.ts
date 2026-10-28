import { z } from "zod";

// Design tokens (spec §9.2) → CSS custom properties in the storefront's root layout, read by
// Tailwind, so token edits apply without a rebuild.

const hex = z.string().regex(/^#(?:[0-9a-fA-F]{3}){1,2}$/, "hex color like #1a1a1a");

const palette = z.object({
  background: hex,
  foreground: hex,
  primary: hex,
  primaryForeground: hex,
  secondary: hex,
  secondaryForeground: hex,
  muted: hex,
  mutedForeground: hex,
  accent: hex,
  accentForeground: hex,
  border: hex,
  destructive: hex,
});

export const themeTokens = z.object({
  colors: palette,
  dark: z.object({ colors: palette.partial() }).optional(),
  typography: z.object({
    fontBody: z.string().min(1).max(200),
    fontHeading: z.string().min(1).max(200),
    baseSizePx: z.number().min(12).max(22).default(16),
    scale: z.number().min(1).max(1.6).default(1.25),
  }),
  radius: z.object({ sm: z.number().min(0).max(32), md: z.number().min(0).max(32), lg: z.number().min(0).max(48) }),
  spacing: z.object({ unitPx: z.number().min(2).max(8).default(4) }),
  shadows: z.record(z.string(), z.string().max(200)).default({}),
  buttons: z
    .object({ radius: z.enum(["none", "sm", "md", "lg", "full"]).default("md"), uppercase: z.boolean().default(false) })
    .default({ radius: "md", uppercase: false }),
});
export type ThemeTokens = z.infer<typeof themeTokens>;

function luminance(color: string) {
  let h = color.slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

// WCAG 2.x contrast ratio, 1–21.
export function contrastRatio(a: string, b: string) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1! + 0.05) / (l2! + 0.05);
}

const PAIRS: Array<[keyof z.infer<typeof palette>, keyof z.infer<typeof palette>]> = [
  ["foreground", "background"],
  ["primaryForeground", "primary"],
  ["secondaryForeground", "secondary"],
  ["mutedForeground", "muted"],
  ["mutedForeground", "background"],
  ["accentForeground", "accent"],
];

// Contrast warnings for the theme editor (spec §9.2, §12.3): text pairs below WCAG AA (4.5:1).
export function contrastWarnings(tokens: ThemeTokens) {
  const check = (mode: "light" | "dark", colors: z.infer<typeof palette>) =>
    PAIRS.flatMap(([fg, bg]) => {
      const ratio = contrastRatio(colors[fg], colors[bg]);
      return ratio < 4.5 ? [{ mode, foreground: fg, background: bg, ratio: Math.round(ratio * 100) / 100, required: 4.5 }] : [];
    });
  return [...check("light", tokens.colors), ...(tokens.dark ? check("dark", { ...tokens.colors, ...tokens.dark.colors }) : [])];
}

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

// CSS variables for the storefront root layout.
export function cssVariables(tokens: ThemeTokens) {
  const vars = (colors: Partial<z.infer<typeof palette>>) =>
    Object.entries(colors)
      .map(([k, v]) => `--color-${kebab(k)}: ${v};`)
      .join(" ");
  const base = [
    vars(tokens.colors),
    `--font-body: ${tokens.typography.fontBody};`,
    `--font-heading: ${tokens.typography.fontHeading};`,
    `--font-size-base: ${tokens.typography.baseSizePx}px;`,
    `--type-scale: ${tokens.typography.scale};`,
    `--radius-sm: ${tokens.radius.sm}px; --radius-md: ${tokens.radius.md}px; --radius-lg: ${tokens.radius.lg}px;`,
    `--spacing-unit: ${tokens.spacing.unitPx}px;`,
    ...Object.entries(tokens.shadows).map(([k, v]) => `--shadow-${kebab(k)}: ${v};`),
  ].join(" ");
  const dark = tokens.dark ? `@media (prefers-color-scheme: dark) { :root { ${vars(tokens.dark.colors)} } }` : "";
  return `:root { ${base} } ${dark}`.trim();
}
