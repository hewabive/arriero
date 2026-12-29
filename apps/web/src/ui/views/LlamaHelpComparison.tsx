import type {
  HelpComparison,
  HelpComparisonRequest,
  HelpInstallation,
} from "@arriero/core";
import {
  Anchor,
  Box,
  Button,
  Group,
  Paper,
  Select,
  Stack,
  Text,
} from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GitCompareArrows } from "lucide-react";
import { useState } from "react";

import { ApiError, compareHelp } from "../../api/client";
import { argumentHelpHref } from "../utils/argument-links";
import { countLabel } from "../utils/plural";
import { formatLocalDateTime } from "../utils/time";
import { editionLabel, helpReasons } from "./help-labels";
import type { HelpController } from "./use-help-component";

function ComparisonResult({ result }: { result: HelpComparison }) {
  const { sameBlock, evidence, cli } = result;
  const differences =
    cli && (cli.absent.length || cli.added.length || cli.changed.length);
  return (
    <Stack gap={4} style={{ overflowWrap: "anywhere" }}>
      <Text size="xs" c="dimmed">
        Compared {formatLocalDateTime(result.checkedAt)} · Publisher coverage ·{" "}
        {helpReasons[result.coverage]}
      </Text>
      <Text size="sm">
        {evidence ? (
          <>
            {result.source === "build" ? "Build record" : "Local Git"} ·{" "}
            {evidence.commit.slice(0, 10)} ·{" "}
            {sameBlock ? "Help table matches" : "Help table differs"} ·{" "}
            {evidence.missingRows
              ? countLabel(evidence.missingRows, "row", "rows") +
                " without a parser flag"
              : "Parser flags found for all rows"}
          </>
        ) : (
          "Source evidence unavailable for this build."
        )}
      </Text>
      {cli ? (
        <>
          <Text size="sm">
            Installed CLI · {countLabel(cli.matched, "matching option")}
          </Text>
          {!!differences && (
            <Box component="details" fz="sm">
              <summary style={{ cursor: "pointer" }}>
                {cli.added.length} extra · {cli.absent.length} absent ·{" "}
                {cli.changed.length} changed
              </summary>
              {!!cli.added.length && (
                <Text size="sm">Only in the CLI · {cli.added.join(", ")}</Text>
              )}
              {!!cli.absent.length && (
                <Text size="sm">
                  Not exposed by this CLI · {cli.absent.join(", ")}
                </Text>
              )}
              {cli.changed.map(({ name, fields }) => (
                <Text key={name} size="sm">
                  {name} · {fields.join(", ")}
                </Text>
              ))}
            </Box>
          )}
        </>
      ) : (
        <Text size="sm" c="orange">
          The installed CLI could not be read.
        </Text>
      )}
      <Text size="xs" c="dimmed">
        Matching help cannot confirm runtime behavior, hardware support or
        effective defaults.
      </Text>
    </Stack>
  );
}

export function LlamaHelpComparison({
  row,
  ctl,
  showCheck,
  affected,
}: {
  row: HelpInstallation;
  ctl: HelpController;
  showCheck: boolean;
  affected: string[];
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const { expected, status } = row;
  const target = status?.context.target;
  const checked =
    showCheck && status?.downloaded ? status.check?.release?.id : null;
  const items = ctl.copies.flatMap(
    ({ id, manifest, repository, provider }, i, all) =>
      provider === "local" &&
      manifest &&
      all.findIndex((copy) => copy.id === id) === i
        ? [
            {
              value: id,
              label:
                editionLabel(manifest) +
                " · " +
                (repository?.series?.locale ?? provider) +
                " · " +
                id.slice(0, 8),
            },
          ]
        : [],
  );
  const selected =
    items.find((item) => item.value === choice) ??
    items.find((item) => item.value === checked) ??
    items.find((item) => item.value === status?.context.edition) ??
    items[0];
  const input: HelpComparisonRequest | null =
    target?.kind === "llama-server" && expected && selected
      ? {
          target: { ...target, kind: "llama-server" },
          expected,
          edition: selected.value,
          review: selected.value === checked ? (status?.review ?? null) : null,
        }
      : null;
  const query = useQuery({
    queryKey: ["compare-help", ctl.activeNodeId, input],
    queryFn: async () => {
      if (!input) throw new Error("Choose an installation and edition first");
      const result = await compareHelp(input).catch((error) => {
        if (error instanceof ApiError && error.status === 410) ctl.refresh();
        throw error;
      });
      await client.invalidateQueries({ queryKey: ["llama-args"] });
      return result.data;
    },
    enabled: false,
    retry: false,
    gcTime: 0,
  });
  if (!input || !selected) return null;
  const result = query.isFetching || query.isError ? null : query.data;
  const approval = result?.approval;
  return (
    <Stack gap="xs">
      <Button
        w="fit-content"
        variant="subtle"
        size="xs"
        leftSection={<GitCompareArrows size={14} />}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {open ? "Hide comparison" : "Compare local help"}
      </Button>
      {open && (
        <Paper p="sm" withBorder>
          <Stack gap="xs">
            <Group align="end" gap="sm">
              <Select
                label="Edition on this node"
                w={340}
                maw="100%"
                data={items}
                value={selected.value}
                onChange={setChoice}
                allowDeselect={false}
                disabled={query.isFetching || ctl.busy}
              />
              <Button
                size="xs"
                variant="light"
                loading={query.isFetching}
                disabled={ctl.busy}
                onClick={() => void query.refetch()}
              >
                Compare with build
              </Button>
              <Anchor
                size="sm"
                href={argumentHelpHref(
                  null,
                  {
                    component: "llama.cpp",
                    edition: selected.value,
                    target: null,
                  },
                  ctl.activeNodeId,
                )}
              >
                Open reference
              </Anchor>
            </Group>
            {query.error && (
              <Text size="sm" c="red">
                {query.error.message}
              </Text>
            )}
            {result ? (
              <ComparisonResult result={result} />
            ) : (
              <Text size="xs" c="dimmed">
                Runs this launcher with --help and refreshes its argument
                catalog. Uses local files only.
              </Text>
            )}
            {result &&
              !approval &&
              result.coverage === "incompatible" &&
              status?.context.edition !== selected.value && (
                <Text size="sm" c="yellow">
                  Reference only.{" "}
                  {ctl.source.settings.policy === "exact"
                    ? "This node requires an exact match."
                    : ctl.source.settings.origin && !input.review
                      ? "Check this repository for updates and compare its proposed edition."
                      : "This edition cannot be attached to the selected build."}
                </Text>
              )}
            {approval && (
              <Button
                size="xs"
                w="fit-content"
                disabled={ctl.busy}
                onClick={() =>
                  ctl.setPreview({
                    title: "Use this reference for the current build?",
                    button: "Use local reference",
                    description: `${selected.label} will supply articles for ${row.path}. The publisher has not confirmed this build. A changed installation or CLI will invalidate the local match.`,
                    affected,
                    change: {
                      kind: "job",
                      operation: { action: "reuse", ...input, approval },
                    },
                  })
                }
              >
                Use local reference
              </Button>
            )}
          </Stack>
        </Paper>
      )}
    </Stack>
  );
}
