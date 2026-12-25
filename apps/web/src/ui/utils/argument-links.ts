import {
  HelpTargetSchema,
  HelpEditionIdSchema,
  type HelpContext,
  type ArgumentOption,
} from "@arriero/core";

export function argumentHelpHref(
  primaryName: string | null,
  help: Pick<HelpContext, "component" | "edition" | "target">,
  node: string,
) {
  const params = new URLSearchParams({ node });
  if (primaryName) params.set("arg", primaryName);
  if (help.edition) params.set("edition", help.edition);
  if (help.target) {
    params.set("kind", help.target.kind);
    params.set("refId", help.target.refId);
    params.set("fingerprint", help.target.fingerprint);
  }
  const engine = help.component === "llama.cpp" ? "" : `/${help.component}`;
  return `#/args${engine}?${params.toString()}`;
}

export function readArgumentHelpRouteParams(
  hash = typeof window === "undefined" ? "" : window.location.hash,
) {
  const params = new URLSearchParams(hash.split("?")[1] ?? "");
  const edition = params.get("edition");
  const target =
    params.has("refId") || params.has("kind") || params.has("fingerprint")
      ? HelpTargetSchema.safeParse({
          kind: params.get("kind"),
          refId: params.get("refId"),
          fingerprint: params.get("fingerprint"),
        })
      : null;
  return {
    arg: params.get("arg")?.trim() || null,
    node: params.get("node"),
    edition,
    target: target?.data ?? null,
    invalid:
      target?.success === false ||
      (edition !== null && !HelpEditionIdSchema.safeParse(edition).success),
  };
}

export function articleLinks(
  options: ArgumentOption[],
  help: HelpContext | undefined,
  node: string,
) {
  const links = new Map<string, string>();
  if (!help?.edition) return links;
  for (const option of options) {
    if (!option.doc.exists) continue;
    const name = option.doc.primaryName ?? option.primaryName;
    const href = argumentHelpHref(name, help, node);
    for (const flag of [name, ...option.names]) {
      links.set(flag, href);
      links.set(flag.replace(/^-+/, "") + ".md", href);
    }
  }
  return links;
}
