import {
  HelpComponentSchema,
  helpRepositories,
  matchingHelpPins,
  type HelpSource,
  type HelpSettings,
} from "@arriero/core";
import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Box,
  Button,
  Code,
  Divider,
  Group,
  Loader,
  Modal,
  Paper,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  Title,
  Tooltip,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  GitBranch,
  RefreshCw,
  Settings2,
  Trash2,
} from "lucide-react";
import { Fragment } from "react";

import { listHelpSources } from "../../api/client";
import { useActiveNode } from "../NodeContext";
import { useHashSubpath } from "../routing";
import { argumentHelpHref } from "../utils/argument-links";
import { countLabel } from "../utils/plural";
import { formatLocalDateTime } from "../utils/time";
import { HelpSourceEditor } from "./HelpSourceEditor";
import { HelpInstallationRow } from "./HelpInstallationRow";
import { HelpTransitionPreview } from "./HelpTransitionPreview";
import { editionLabel, helpNames, seriesLabel } from "./help-labels";
import { useHelpComponent, type HelpController } from "./use-help-component";

function HelpSourcePanel({ ctl }: { ctl: HelpController }) {
  const { source, busy, setPreview, installations } = ctl;
  const { settings } = source;
  const { enabled, origin } = settings;
  const repositories = helpRepositories(settings);
  return (
    <Paper withBorder p="md" radius="sm">
      <Stack gap="sm">
        <Group justify="space-between">
          <Group gap="xs">
            <GitBranch size={17} />
            <Title order={4}>Help source</Title>
            <Badge color="gray" variant="light">
              {settings.policy === "exact"
                ? "Exact only"
                : "Compatible allowed"}
            </Badge>
          </Group>
          <Group gap="md">
            <Switch
              label="Enabled"
              checked={enabled}
              disabled={busy}
              onChange={() => {
                const change = {
                  kind: "settings" as const,
                  source,
                  settings: { ...settings, enabled: !enabled },
                };
                if (enabled)
                  setPreview({
                    title: `Disable ${helpNames[source.component]} help?`,
                    button: "Disable",
                    description:
                      "Article lookup and updates will stop for this engine. All selections, downloads and pins will be retained.",
                    affected: installations.map((item) => item.name),
                    change,
                  });
                else ctl.change(change);
              }}
            />
            <Button
              variant="default"
              size="xs"
              disabled={busy || !enabled}
              onClick={() => ctl.setEditing(source)}
              leftSection={<Settings2 size={14} />}
            >
              {repositories.length ? "Manage repositories" : "Add repository"}
            </Button>
          </Group>
        </Group>
        {repositories.map((r) => (
          <Box key={r.origin} style={{ overflowWrap: "anywhere" }}>
            <Group gap="xs">
              <Text size="sm" fw={500}>
                {r.series
                  ? seriesLabel(r.series)
                  : "Legacy repository · Language unknown"}
              </Text>
              {r.enabled === false && (
                <Badge color="gray" size="xs" variant="light">
                  Updates off
                </Badge>
              )}
              {r.origin === origin && (
                <Badge size="xs" variant="light">
                  Default
                </Badge>
              )}
            </Group>
            <Text ff="monospace" size="xs" c="dimmed">
              {r.origin}
            </Text>
          </Box>
        ))}
        {!origin && (
          <Text c="dimmed" size="sm">
            Local help only. Choose a default repository to enable update
            checks.
          </Text>
        )}
      </Stack>
    </Paper>
  );
}

function JobPanel({ ctl }: { ctl: HelpController }) {
  const { job } = ctl;
  if (!job) return null;
  const failed = job.status === "failed";
  const action = {
    check: "Check",
    download: "Download",
    install: "Installation",
    activate: "Activation",
    reuse: "Local reference",
  }[job.operation.action];
  const name = ctl.installations.find(
    (row) => row.refId === job.operation.target.refId,
  )?.name;
  return (
    <Paper withBorder p="sm" radius="sm">
      <Group justify="space-between" gap="sm">
        <Box style={{ flex: "1 1 240px" }} miw={0}>
          <Group gap="xs">
            {ctl.running && <Loader size="xs" />}
            <Text size="sm" fw={500}>
              {action}
              {name ? ` · ${name}` : ""}
            </Text>
            <Badge
              color={
                failed
                  ? "red"
                  : ctl.running
                    ? "blue"
                    : job.status === "succeeded"
                      ? "teal"
                      : "gray"
              }
              variant="light"
            >
              {job.status}
            </Badge>
            <Text size="xs" c="dimmed">
              {formatLocalDateTime(job.finishedAt ?? job.startedAt)}
            </Text>
          </Group>
          {(ctl.running || failed) && (
            <Text
              size="sm"
              c={failed ? "red" : "dimmed"}
              style={{ overflowWrap: "anywhere" }}
            >
              {job.error ?? job.logLines.at(-1)}
            </Text>
          )}
        </Box>
        {ctl.running && (
          <Button
            size="xs"
            color="red"
            variant="light"
            disabled={ctl.saving}
            onClick={() => ctl.change({ kind: "cancel", id: job.id })}
          >
            Cancel job
          </Button>
        )}
        <details>
          <summary
            style={{
              cursor: "pointer",
              fontSize: "var(--mantine-font-size-sm)",
            }}
          >
            Job log
          </summary>
          <Code
            block
            mt="xs"
            style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
          >
            {job.logLines.join("\n")}
          </Code>
        </details>
      </Group>
    </Paper>
  );
}

function Editions({ ctl }: { ctl: HelpController }) {
  const { source, copies } = ctl;
  const { settings, component } = source;
  function unpin(pin: HelpSettings["pins"][number]) {
    const next = {
      ...settings,
      pins: settings.pins.filter((item) => item !== pin),
    };
    ctl.setPreview({
      title: "Remove this pin?",
      button: "Unpin",
      description:
        "Future checks can propose a different revision. Existing selections will stay in place.",
      affected: ctl.installations
        .filter(
          (row) =>
            row.identity &&
            matchingHelpPins(settings, row.identity, pin.source).includes(pin),
        )
        .map((row) => row.name),
      change: { kind: "settings", source, settings: next },
    });
  }
  return (
    <Paper withBorder p="md" radius="sm">
      <Stack gap="sm">
        <Title order={4}>Editions on this node</Title>
        {!copies.length && (
          <Text c="dimmed" size="sm">
            No editions available offline.
          </Text>
        )}
        {copies.map(({ id, manifest, provider, protectedBy, repository }) => (
          <Group key={provider + id} justify="space-between" gap="xs">
            <Group gap="xs">
              <Badge
                variant="light"
                color={provider === "bundled" ? "gray" : "blue"}
              >
                {provider === "bundled" ? "Legacy reference" : provider}
              </Badge>
              {manifest ? (
                <Anchor
                  size="sm"
                  href={argumentHelpHref(
                    null,
                    { component, edition: id, target: null },
                    ctl.activeNodeId,
                  )}
                >
                  {editionLabel(manifest, repository)}
                </Anchor>
              ) : (
                <Text c="orange" size="sm">
                  Invalid files
                </Text>
              )}
              <Text size="xs" ff="monospace" c="dimmed" title={id}>
                {id.slice(0, 10)}
              </Text>
              {protectedBy.map((reason) => (
                <Badge key={reason} variant="outline" color="gray">
                  {reason === "pin"
                    ? "Pinned"
                    : reason === "invalid-selection"
                      ? "Check selections"
                      : reason}
                </Badge>
              ))}
            </Group>
            {provider === "local" && !protectedBy.length && (
              <Button
                variant="subtle"
                color="red"
                size="xs"
                leftSection={<Trash2 size={14} />}
                disabled={ctl.busy}
                onClick={() =>
                  ctl.setPreview({
                    title: "Remove this local edition?",
                    button: "Remove",
                    danger: true,
                    description: `Remove ${manifest ? editionLabel(manifest, repository) : id.slice(0, 10)} from this node. Open reference links will expire. You will need the source to download it again.`,
                    affected: [],
                    change: { kind: "remove", id },
                  })
                }
              >
                Remove
              </Button>
            )}
          </Group>
        ))}
        {settings.pins.length > 0 && (
          <>
            <Divider />
            <Title order={4}>Pinned targets</Title>
            {settings.pins.map((pin) => (
              <Group key={JSON.stringify(pin)} justify="space-between" gap="xs">
                <Text size="sm">
                  {pin.source ? pin.source + " · " : ""}
                  {pin.distribution}{" "}
                  {"version" in pin ? pin.version : pin.commit.slice(0, 12)} ·{" "}
                  {pin.edition.slice(0, 10)}
                </Text>
                <Button
                  variant="default"
                  size="xs"
                  disabled={ctl.busy}
                  onClick={() => unpin(pin)}
                >
                  Remove pin
                </Button>
              </Group>
            ))}
          </>
        )}
      </Stack>
    </Paper>
  );
}

function ComponentPanel({ source }: { source: HelpSource }) {
  const ctl = useHelpComponent(source);
  const { preview, installations } = ctl;
  const covered = installations.filter(
    (item) => item.status?.context.edition,
  ).length;
  return (
    <Stack gap="md">
      <HelpSourcePanel ctl={ctl} />
      <Group justify="end">
        <HelpTransitionPreview component={source.component} busy={ctl.busy} />
      </Group>
      {ctl.error && <Alert color="red">{ctl.error.message}</Alert>}
      <JobPanel ctl={ctl} />
      {!source.settings.enabled ? (
        <Alert color="gray">
          Help is disabled for {helpNames[source.component]}. Enable it to
          browse editions and check for updates.
        </Alert>
      ) : (
        <>
          <Paper withBorder p="md" radius="sm">
            <Stack gap="md">
              <Group justify="space-between" gap="sm">
                <Group gap="sm">
                  <Title order={4}>Installations</Title>
                  {ctl.loading ? (
                    <Loader size="xs" />
                  ) : (
                    <Text size="sm" c="dimmed">
                      {covered} of{" "}
                      {countLabel(installations.length, "installation")} covered
                    </Text>
                  )}
                </Group>
                <Group gap="sm">
                  <Anchor size="sm" href="#/paths">
                    Path catalog
                  </Anchor>
                  <Tooltip label="Refresh local inventory">
                    <ActionIcon
                      variant="default"
                      aria-label="Refresh local inventory"
                      loading={ctl.refreshing}
                      onClick={ctl.refresh}
                    >
                      <RefreshCw size={15} />
                    </ActionIcon>
                  </Tooltip>
                </Group>
              </Group>
              {!ctl.loading && !installations.length && !ctl.error && (
                <Text size="sm" c="dimmed">
                  Register a {helpNames[source.component]} launcher in the path
                  catalog to match help to its version.
                </Text>
              )}
              {installations.map((row) => (
                <Fragment key={row.refId}>
                  <Divider />
                  <HelpInstallationRow row={row} ctl={ctl} />
                </Fragment>
              ))}
            </Stack>
          </Paper>
          {!ctl.loading && <Editions ctl={ctl} />}
        </>
      )}
      {ctl.editing && <HelpSourceEditor source={ctl.editing} ctl={ctl} />}
      {preview && (
        <Modal
          opened
          title={preview.title}
          onClose={() => ctl.setPreview(null)}
        >
          <Stack>
            <Text size="sm" style={{ overflowWrap: "anywhere" }}>
              {preview.description}
            </Text>
            {preview.affected.length > 0 && (
              <Box>
                <Text fw={600} size="sm">
                  Affected installations
                </Text>
                {preview.affected.map((name) => (
                  <Text size="sm" key={name}>
                    {name}
                  </Text>
                ))}
              </Box>
            )}
            <Group justify="flex-end">
              <Button variant="default" onClick={() => ctl.setPreview(null)}>
                Cancel
              </Button>
              <Button
                color={preview.danger ? "red" : "blue"}
                loading={ctl.saving}
                disabled={ctl.busy}
                onClick={() => ctl.change(preview.change)}
              >
                {preview.button}
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
    </Stack>
  );
}

export function ComponentsView() {
  const { activeNodeId } = useActiveNode();
  const [subpath, setSubpath] = useHashSubpath("components");
  const component = HelpComponentSchema.safeParse(subpath).data ?? "llama.cpp";
  const sources = useQuery({
    queryKey: ["help-sources", activeNodeId],
    queryFn: listHelpSources,
    retry: false,
  });
  const source = sources.data?.data.find(
    (item) => item.component === component,
  );
  return (
    <Stack gap="md">
      <Group justify="space-between" gap="xs">
        <SegmentedControl
          aria-label="Help component"
          value={component}
          onChange={setSubpath}
          data={HelpComponentSchema.options.map((value) => ({
            value,
            label: helpNames[value],
          }))}
        />
        <Button
          component="a"
          size="xs"
          variant="subtle"
          leftSection={<BookOpen size={15} />}
          href={component === "llama.cpp" ? "#/args" : "#/args/" + component}
        >
          Arguments
        </Button>
      </Group>
      {sources.isLoading && <Loader size="sm" />}
      {sources.error && <Alert color="red">{sources.error.message}</Alert>}
      {source && (
        <ComponentPanel key={activeNodeId + ":" + component} source={source} />
      )}
    </Stack>
  );
}
