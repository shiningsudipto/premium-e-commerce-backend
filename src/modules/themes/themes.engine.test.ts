import { describe, expect, it } from "vitest";
import { validateBlocks } from "../content/blocks.schemas.js";
import { contrastRatio, contrastWarnings, cssVariables, themeTokens } from "./themes.engine.js";

const tokens = themeTokens.parse({
  colors: {
    background: "#ffffff",
    foreground: "#111111",
    primary: "#1f3a2e",
    primaryForeground: "#ffffff",
    secondary: "#f2ede4",
    secondaryForeground: "#1f3a2e",
    muted: "#f5f5f4",
    mutedForeground: "#cccccc",
    accent: "#b45309",
    accentForeground: "#ffffff",
    border: "#e7e5e4",
    destructive: "#b91c1c",
  },
  dark: { colors: { background: "#000000", foreground: "#222222" } },
  typography: { fontBody: "Inter", fontHeading: "Fraunces" },
  radius: { sm: 4, md: 8, lg: 16 },
  spacing: {},
});

describe("theme tokens (spec §9.2)", () => {
  it("computes WCAG contrast ratios", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 0);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 1);
  });

  it("warns about text pairs below AA in light and dark modes", () => {
    const warnings = contrastWarnings(tokens);
    expect(warnings.map((w) => `${w.mode}:${w.foreground}/${w.background}`)).toEqual(
      expect.arrayContaining(["light:mutedForeground/muted", "light:mutedForeground/background", "dark:foreground/background"]),
    );
    expect(warnings.some((w) => w.foreground === "primaryForeground" && w.mode === "light")).toBe(false);
  });

  it("emits CSS variables, with dark mode in a media query", () => {
    const css = cssVariables(tokens);
    expect(css).toContain("--color-primary-foreground: #ffffff;");
    expect(css).toContain("--radius-md: 8px;");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
  });
});

describe("block validation (spec §9.1)", () => {
  it("fills defaults, validates props and nested containers", () => {
    const { blocks, errors, permissions } = validateBlocks([
      { type: "hero", props: { heading: "Hi" } },
      {
        type: "columns",
        props: {},
        children: [
          { type: "spacer", props: {} },
          // an unknown size is invalid (an image block without an image is allowed: it shows a placeholder)
          { type: "spacer", props: { size: "huge" } },
        ],
      },
    ]);
    expect(blocks[0]!.props).toMatchObject({ heading: "Hi", align: "center" });
    expect(Object.keys(errors)).toEqual(["blocks[1].children[1].props"]);
    expect(permissions.size).toBe(0);
  });

  it("rejects unknown types and children in non-containers, and reports permission-gated blocks", () => {
    const { errors, permissions } = validateBlocks([
      { type: "teleporter", props: {} },
      { type: "spacer", props: {}, children: [{ type: "spacer", props: {} }] },
      { type: "custom_html", props: { html: "<b>hi</b>" } },
    ]);
    expect(errors["blocks[0]"]).toContain("unknown block type");
    expect(errors["blocks[1].children"]).toContain("can't contain blocks");
    expect([...permissions]).toEqual(["content.html.write"]);
  });
});
