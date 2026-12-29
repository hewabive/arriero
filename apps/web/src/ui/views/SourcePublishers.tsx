import {
  helpRepositories,
  pathCatalogBinaryEngineKind,
  SourceBatchRequestSchema,
  type HelpComponent,
  type PublisherCoverage,
  type SourcePublisherStatus,
} from "@arriero/core";
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Code,
  Group,
  Modal,
  Paper,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import {
  comparePublisher,
  listHelpSources,
  listPathCatalog,
} from "../../api/client";
import { TouchSelect } from "../components/TouchCombobox";
import { useActiveNode } from "../NodeContext";
import { countLabel } from "../utils/plural";
import type { SourceBatchController } from "./SourceBatchPanel";
import { helpNames } from "./help-labels";

function PublisherDialog({
  component,
  ctl,
  close,
}: {
  component: HelpComponent;
  ctl: SourceBatchController;
  close: () => void;
}) {
  const { activeNodeId } = useActiveNode();
  const [origin, setOrigin] = useState("");
  const [directory, setDirectory] = useState("");
  const query = useQuery({
    queryKey: ["help-sources", activeNodeId],
    queryFn: listHelpSources,
    retry: false,
  });
  const settings = query.data?.data.find(
    (s) => s.component === component,
  )?.settings;
  const sources = settings ? helpRepositories(settings) : [];
  function choose(value: string) {
    setOrigin(value);
    setDirectory(
      value
        .trim()
        .split(/[/:]/)
        .at(-1)
        ?.replace(/\.git$/, "") ?? "",
    );
  }
  const input = {
    component,
    directory,
    origin: origin.trim(),
    action: "clone",
  } as const;
  const valid = SourceBatchRequestSchema.safeParse(input).success;
  return (
    <Modal
      opened
      onClose={close}
      title={"Add " + helpNames[component] + " publisher"}
    >
      <Stack>
        <Text size="sm">
          Use a trusted development repository with a main branch, series
          descriptor and release index. Installed help stays unchanged.
        </Text>
        {sources.length > 0 && (
          <TouchSelect
            label="From Components"
            placeholder="Use a configured origin"
            data={sources.map((s) => ({
              value: s.origin,
              label: s.series?.id ?? s.origin,
            }))}
            onChange={(v) => {
              if (v) choose(v);
            }}
          />
        )}
        <TextInput
          label="Git origin"
          value={origin}
          onChange={(e) => choose(e.currentTarget.value)}
          placeholder="HTTPS, SSH or file URL"
        />
        <TextInput
          label="Directory under runtime/help-publishers"
          value={directory}
          onChange={(e) => setDirectory(e.currentTarget.value)}
          description="Use a single directory name. Existing files are preserved."
        />
        <Group justify="flex-end">
          <Button
            variant="default"
            disabled={!valid || ctl.busy}
            onClick={() => {
              ctl.start({ ...input, action: "register" });
              close();
            }}
          >
            Register existing
          </Button>
          <Button
            disabled={!valid || ctl.busy}
            onClick={() => {
              ctl.start(input);
              close();
            }}
          >
            Clone for development
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function LauncherComparison({
  directory,
  edition,
}: {
  directory: string;
  edition: string;
}) {
  const [open, setOpen] = useState(false);
  const [refId, setRefId] = useState<string | null>(null);
  const paths = useQuery({
    queryKey: ["path-catalog", "binary", "source-comparison"],
    queryFn: () => listPathCatalog("binary"),
    enabled: open,
  });
  const options =
    paths.data?.data
      .filter((p) => pathCatalogBinaryEngineKind(p) === "llama-server")
      .map((p) => ({ value: p.id, label: p.name })) ?? [];
  const compare = useMutation({ mutationFn: comparePublisher });
  const result = compare.data?.data;
  const cli = result?.cli;
  return (
    <Stack gap={5}>
      <Anchor
        component="button"
        w="fit-content"
        size="xs"
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide comparison" : "Compare installed CLI"}
      </Anchor>
      {open && (
        <>
          <Group align="end" gap="xs">
            <TouchSelect
              label="Installed llama-server"
              placeholder="Select a binary"
              data={options}
              value={refId}
              onChange={(v) => {
                setRefId(v);
                compare.reset();
              }}
              disabled={compare.isPending}
            />
            <Button
              variant="light"
              size="xs"
              loading={compare.isPending}
              disabled={!refId}
              onClick={() => {
                if (refId) compare.mutate({ directory, edition, refId });
              }}
            >
              Run --help
            </Button>
          </Group>
          {!paths.isLoading && !options.length && (
            <Text size="xs">
              {paths.error?.message ??
                "Register a llama-server binary in the path catalog first."}
            </Text>
          )}
          {compare.error && (
            <Text size="sm" c="red">
              {compare.error.message}
            </Text>
          )}
          {result && (
            <Text size="xs">
              Build {result.commit?.slice(0, 12) ?? "unknown"} ·{" "}
              {result.sameBlock === null
                ? "Build table unavailable"
                : result.sameBlock
                  ? "Build table matches"
                  : "Build table differs"}
            </Text>
          )}
          {result && !cli && (
            <Text size="sm" c="yellow">
              No fresh CLI catalog available
            </Text>
          )}
          {cli && (
            <Stack gap={3}>
              <Text size="sm">{countLabel(cli.matched, "matching flag")}</Text>
              {cli.added.length > 0 && (
                <Text size="xs">Only in CLI · {cli.added.join(", ")}</Text>
              )}
              {cli.absent.length > 0 && (
                <Text size="xs">Only in edition · {cli.absent.join(", ")}</Text>
              )}
              {cli.changed.map((v) => (
                <Text size="xs" key={v.name}>
                  {v.name} · {v.fields.join(", ")}
                </Text>
              ))}
            </Stack>
          )}
        </>
      )}
    </Stack>
  );
}

function Coverage({
  coverage: c,
  publisher: p,
}: {
  coverage: PublisherCoverage;
  publisher: SourcePublisherStatus;
}) {
  const llama = p.series.component === "llama.cpp";
  return (
    <Stack gap={4}>
      <Group gap="xs">
        <Badge variant="light" color="grape">
          Edition {c.version} r{c.revision}
        </Badge>
        <Text c="dimmed" size="xs">
          Source {c.sourceCommit.slice(0, 12)}
        </Text>
        {c.latestTag && <Text size="xs">Latest local tag {c.latestTag}</Text>}
      </Group>
      {!c.comparedCommit ? (
        <Text size="xs" c="dimmed">
          Engine checkout unavailable for comparison
        </Text>
      ) : llama ? (
        <>
          <Text size="sm" c={c.sameBlock ? "teal" : "yellow"}>
            {c.sameBlock ? "Generated help matches" : "Generated help differs"}{" "}
            at {c.comparedCommit.slice(0, 12)}
            {c.commitsSince !== null &&
              " · " + countLabel(c.commitsSince, "commit") + " since edition"}
          </Text>
          {c.missingRows !== null && c.missingRows > 0 && (
            <Text c="yellow" size="sm">
              {countLabel(c.missingRows, "table row")} missing from the parser
            </Text>
          )}
          {c.diff && (
            <details>
              <summary>Show table changes</summary>
              <Code block mah={300} style={{ overflow: "auto" }}>
                {c.diff}
              </Code>
            </details>
          )}
        </>
      ) : c.gaps.length ? (
        <Text c="yellow" size="sm">
          Missing stable editions · {c.gaps.join(", ")}
        </Text>
      ) : c.latestTag && !c.conflicts.length ? (
        <Text size="sm" c="teal">
          No gaps found in the tracked stable tags
        </Text>
      ) : null}
      {c.conflicts.length > 0 && (
        <Text size="sm" c="red">
          Source commit conflicts · {c.conflicts.join(", ")}
        </Text>
      )}
      {llama && (
        <LauncherComparison
          key={c.edition}
          directory={p.directory}
          edition={c.edition}
        />
      )}
    </Stack>
  );
}

export function SourcePublishers({
  component,
  rows,
  ctl,
}: {
  component: HelpComponent;
  rows: SourcePublisherStatus[];
  ctl: SourceBatchController;
}) {
  const [adding, setAdding] = useState(false);
  const [forget, setForget] = useState<SourcePublisherStatus | null>(null);
  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <Title order={5}>Help publishers</Title>
        <Button
          variant="subtle"
          size="compact-xs"
          disabled={ctl.busy}
          onClick={() => setAdding(true)}
          leftSection={<Plus size={13} />}
        >
          Add publisher
        </Button>
      </Group>
      {adding && (
        <PublisherDialog
          component={component}
          ctl={ctl}
          close={() => setAdding(false)}
        />
      )}
      {forget && (
        <Modal
          opened
          onClose={() => setForget(null)}
          title="Remove registration?"
        >
          <Stack>
            <Text size="sm">
              Sync all will skip {forget.directory}. The working tree, tags and
              installed editions will stay on disk.
            </Text>
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setForget(null)}>
                Cancel
              </Button>
              <Button
                color="red"
                disabled={ctl.busy}
                onClick={() => {
                  ctl.start({
                    action: "forget",
                    directory: forget.directory,
                    seriesId: forget.series.id,
                  });
                  setForget(null);
                }}
              >
                Remove registration
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
      {!rows.length && (
        <Text size="xs" c="dimmed">
          Optional development checkouts. Manage installed editions in{" "}
          <Anchor size="xs" href={"#/components/" + component}>
            Components
          </Anchor>
          .
        </Text>
      )}
      {rows.map((p) => (
        <Paper
          p="sm"
          withBorder
          key={p.directory}
          style={{ overflowWrap: "anywhere" }}
        >
          <Stack gap="xs">
            <Group justify="space-between" gap="xs">
              <Group gap="xs">
                <Text size="sm" fw={600}>
                  {p.series.id}
                </Text>
                <Badge variant="outline">{p.series.locale}</Badge>
                <Badge
                  variant="light"
                  color={
                    p.state === "dirty"
                      ? "yellow"
                      : p.state === "invalid"
                        ? "red"
                        : "gray"
                  }
                >
                  {p.registered ? p.state : "Unregistered"}
                </Badge>
                {p.commit && (
                  <Text size="xs" c="dimmed">
                    {p.branch ?? "detached"} · {p.commit.slice(0, 10)}
                  </Text>
                )}
              </Group>
              <Group gap={6}>
                {!p.registered ? (
                  <Button
                    size="compact-xs"
                    disabled={ctl.busy}
                    onClick={() =>
                      ctl.start({
                        action: "register",
                        component,
                        origin: p.origin,
                        directory: p.directory,
                      })
                    }
                  >
                    Register
                  </Button>
                ) : (
                  <>
                    {p.state === "missing" ? (
                      <Button
                        size="compact-xs"
                        disabled={ctl.busy}
                        onClick={() =>
                          ctl.start({
                            action: "clone",
                            component,
                            origin: p.origin,
                            directory: p.directory,
                          })
                        }
                      >
                        Clone
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="compact-xs"
                          variant="light"
                          disabled={ctl.busy || !p.commit}
                          onClick={() =>
                            ctl.start({
                              action: "check",
                              directory: p.directory,
                            })
                          }
                        >
                          Check
                        </Button>
                        <Button
                          size="compact-xs"
                          variant="default"
                          disabled={
                            ctl.busy ||
                            p.state !== "ready" ||
                            p.branch !== "main"
                          }
                          onClick={() =>
                            ctl.start({
                              action: "sync",
                              directory: p.directory,
                            })
                          }
                        >
                          Sync
                        </Button>
                      </>
                    )}
                    <Button
                      size="compact-xs"
                      color="gray"
                      variant="subtle"
                      disabled={ctl.busy}
                      onClick={() => setForget(p)}
                    >
                      Forget
                    </Button>
                  </>
                )}
              </Group>
            </Group>
            <Text size="xs" ff="monospace" c="dimmed">
              {p.repoPath}
              <br />
              {p.origin}
            </Text>
            {p.error && <Alert color="red">{p.error}</Alert>}
            {p.coverageError && <Alert color="yellow">{p.coverageError}</Alert>}
            {p.coverage && <Coverage coverage={p.coverage} publisher={p} />}
            {p.registered && p.commit && !p.coverage && !p.coverageError && (
              <Text size="xs">
                No supported versioned releases found on main
              </Text>
            )}
          </Stack>
        </Paper>
      ))}
    </Stack>
  );
}
