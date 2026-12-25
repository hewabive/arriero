import {
  HelpComponentSchema,
  HelpSettingsSchema,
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
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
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
import { Fragment, useState } from "react";

import { listHelpSources } from "../../api/client";
import { useActiveNode } from "../NodeContext";
import { useHashSubpath } from "../routing";
import { argumentHelpHref } from "../utils/argument-links";
import { countLabel } from "../utils/plural";
import { formatLocalDateTime } from "../utils/time";
import { HelpInstallationRow } from "./HelpInstallationRow";
import { editionLabel, helpNames } from "./help-labels";
import { useHelpComponent, type HelpController } from "./use-help-component";

function SourceEditor({
  ctl,
  source,
}: {
  ctl: HelpController;
  source: HelpSource;
}) {
  const [origin, setOrigin] = useState(source.settings.origin ?? "");
  const [policy, setPolicy] = useState(source.settings.policy);
  const settings = {
    ...source.settings,
    origin: origin.trim() || null,
    policy,
  };
  const valid = HelpSettingsSchema.safeParse(settings);
  return (
    <Modal
      opened
      title={`${helpNames[source.component]} help source`}
      onClose={() => ctl.setEditing(null)}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (valid.success && !ctl.busy)
            ctl.change({ kind: "settings", source, settings: valid.data });
        }}
      >
        <Stack>
          <TextInput
            label="Git origin"
            placeholder="https://host/engine-help.git"
            description="Use a trusted HTTPS, SSH or file:/// URL. Leave blank for local help only."
            value={origin}
            onChange={(event) => setOrigin(event.currentTarget.value)}
            error={valid.success ? null : valid.error.issues[0]?.message}
          />
          <Select
            label="Match policy"
            allowDeselect={false}
            data={[
              {
                value: "compatible",
                label: "Exact and explicitly compatible targets",
              },
              { value: "exact", label: "Exact targets only" },
            ]}
            value={policy}
            onChange={(value) =>
              setPolicy(value === "exact" ? "exact" : "compatible")
            }
          />
          <Text size="sm" c="dimmed">
            Changes apply to every {helpNames[source.component]} installation on
            this node. Switching to exact matches hides compatible-only
            articles. Saved selections and local copies are retained.
          </Text>
          {ctl.installations.length > 0 && source.settings.enabled && (
            <Box>
              <Text fw={600} size="sm">
                Affected installations
              </Text>
              {ctl.installations.map((row) => (
                <Text key={row.refId} size="sm">
                  {row.name}
                </Text>
              ))}
            </Box>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => ctl.setEditing(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!valid.success || ctl.busy}
              loading={ctl.saving}
            >
              Save source
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

function HelpSourcePanel({ ctl }: { ctl: HelpController }) {
  const { source, busy, setPreview, installations } = ctl;
  const { settings } = source;
  const { enabled, origin } = settings;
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
              disabled={busy}
              onClick={() => ctl.setEditing(source)}
              leftSection={<Settings2 size={14} />}
            >
              {origin ? "Edit source" : "Set source"}
            </Button>
          </Group>
        </Group>
        {origin ? (
          <Text ff="monospace" size="sm" style={{ overflowWrap: "anywhere" }}>
            {origin}
          </Text>
        ) : (
          <Text c="dimmed" size="sm">
            Local help only. Set a Git source to check for updates.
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
    activate: "Activation",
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
            matchingHelpPins(settings, row.identity).includes(pin),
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
        {copies.map(({ id, manifest, provider, protectedBy }) => (
          <Group key={provider + id} justify="space-between" gap="xs">
            <Group gap="xs">
              <Badge
                variant="light"
                color={provider === "bundled" ? "gray" : "blue"}
              >
                {provider}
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
                  {editionLabel(manifest)}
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
                    description: `Remove ${manifest ? editionLabel(manifest) : id.slice(0, 10)} from this node. Open reference links will expire. You will need the source to download it again.`,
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
      {ctl.editing && <SourceEditor source={ctl.editing} ctl={ctl} />}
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
      {source && <ComponentPanel key={component} source={source} />}
    </Stack>
  );
}
