import {
  matchingHelpPins,
  proposeHelpEdition,
  type HelpInstallation,
  type HelpSettings,
} from "@arriero/core";
import {
  Anchor,
  Badge,
  Box,
  Button,
  Group,
  Paper,
  Select,
  Stack,
  Text,
} from "@mantine/core";
import { Download, Pin, PinOff, RotateCcw, Search } from "lucide-react";

import { argumentHelpHref } from "../utils/argument-links";
import { formatLocalDateTime } from "../utils/time";
import { editionLabel, helpReasons } from "./help-labels";
import type { HelpController } from "./use-help-component";

function pinFor(
  row: HelpInstallation,
  ctl: HelpController,
): HelpSettings["pins"][number] | null {
  const { identity, status } = row;
  const edition = status?.context.edition;
  if (!identity?.distribution || !edition) return null;
  const { distribution, version, commit } = identity;
  if (version) return { distribution, version, edition };
  if (!commit) return null;
  const manifest = ctl.copies.find((copy) => copy.id === edition)?.manifest;
  const full =
    commit.length === 40
      ? commit
      : [manifest?.target, ...(manifest?.compatible ?? [])].find((target) =>
          target?.commit?.startsWith(commit),
        )?.commit;
  return full ? { distribution, commit: full, edition } : null;
}

function InstallationActions({
  row,
  ctl,
}: {
  row: HelpInstallation;
  ctl: HelpController;
}) {
  const { identity, status, expected, enabled } = row;
  const { source, busy, change, setPreview } = ctl;
  const { settings } = source;
  const target = status?.context.target;
  if (!target || !identity || !expected) return null;
  const { context, previous, check, downloaded, review } = status;
  const release = check?.release;
  const pins = matchingHelpPins(settings, identity);
  const pin = pinFor(row, ctl);
  const offlineChoices =
    enabled && !settings.origin
      ? ctl.copies.flatMap(({ id, manifest }, index, copies) => {
          if (
            !manifest ||
            id === context.edition ||
            pins.some((pin) => pin.edition !== id) ||
            copies.findIndex((copy) => copy.id === id) !== index ||
            !proposeHelpEdition(
              identity,
              [{ id, manifest }],
              null,
              settings.policy,
            ).edition
          )
            return [];
          return [
            {
              value: id,
              label: editionLabel(manifest) + " · " + id.slice(0, 8),
            },
          ];
        })
      : [];
  const affected = ctl.installations
    .filter((item) => item.kind === row.kind && item.path === row.path)
    .map((item) => item.name);
  const previousManifest = ctl.copies.find(
    (copy) => copy.id === previous,
  )?.manifest;
  function togglePin() {
    const matches = pins.length ? pins : pin ? [pin] : [];
    const next = {
      ...settings,
      pins: pins.length
        ? settings.pins.filter((item) => !pins.includes(item))
        : [...settings.pins, ...matches],
    };
    setPreview({
      title: pins.length ? "Unpin this target?" : "Pin the active edition?",
      button: pins.length ? "Unpin" : "Pin edition",
      description: pins.length
        ? "Future checks can propose newer revisions. Current selections will stay in place."
        : "Checks, activation and rollback will be limited to this edition for all installations of this target. Existing selections will stay in place.",
      affected: ctl.installations
        .filter(
          (item) =>
            item.identity &&
            matchingHelpPins({ ...settings, pins: matches }, item.identity)
              .length,
        )
        .map((item) => item.name),
      change: { kind: "settings", source, settings: next },
    });
  }
  return (
    <>
      {enabled && check && (
        <Paper p="sm" bg="var(--mantine-color-default-hover)" radius="sm">
          <Group justify="space-between" gap="sm">
            <Box>
              <Text size="sm" fw={500}>
                {release
                  ? release.id === context.edition
                    ? "Already active"
                    : editionLabel(release.manifest)
                  : helpReasons[check.reason]}
              </Text>
              {release && (
                <Text size="xs" c="dimmed">
                  {helpReasons[check.reason]} ·{" "}
                  {release.packageCommit.slice(0, 10)}
                  {release.id !== context.edition && downloaded
                    ? " · Downloaded"
                    : ""}
                </Text>
              )}
            </Box>
            {release &&
              review &&
              release.id !== context.edition &&
              (downloaded ? (
                <Button
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    setPreview({
                      title: "Activate this edition?",
                      button: "Activate",
                      description: `${editionLabel(release.manifest)} will become active for ${row.path}. ${context.edition ? "The current edition will be kept for rollback." : ""} The engine will keep running.`,
                      affected,
                      change: {
                        kind: "job",
                        operation: {
                          action: "activate",
                          target,
                          review,
                          edition: release.id,
                        },
                      },
                    })
                  }
                >
                  Activate
                </Button>
              ) : (
                <Button
                  size="xs"
                  leftSection={<Download size={14} />}
                  disabled={busy}
                  onClick={() =>
                    change({
                      kind: "job",
                      operation: {
                        action: "download",
                        target,
                        review,
                        edition: release.id,
                      },
                    })
                  }
                >
                  Download
                </Button>
              ))}
          </Group>
        </Paper>
      )}
      <Group gap="xs">
        {offlineChoices.length > 0 && (
          <Select
            size="xs"
            aria-label="Activate offline edition"
            placeholder="Choose offline edition"
            value={null}
            data={offlineChoices}
            disabled={busy}
            onChange={(value) => {
              const choice = offlineChoices.find(
                (item) => item.value === value,
              );
              if (!choice) return;
              setPreview({
                title: "Activate offline help?",
                button: "Activate",
                description: `Use ${choice.label} from this node’s files for ${row.path}.`,
                affected,
                change: {
                  kind: "selection",
                  change: {
                    action: "select",
                    target,
                    expected,
                    edition: choice.value,
                  },
                },
              });
            }}
          />
        )}
        {enabled && settings.origin && (
          <Button
            variant="light"
            size="xs"
            leftSection={<Search size={14} />}
            disabled={busy}
            onClick={() =>
              change({ kind: "job", operation: { action: "check", target } })
            }
          >
            Check for updates
          </Button>
        )}
        {enabled && (pin || pins.length > 0) && (
          <Button
            variant="default"
            size="xs"
            leftSection={pins.length ? <PinOff size={13} /> : <Pin size={13} />}
            disabled={busy}
            onClick={togglePin}
          >
            {pins.length ? "Unpin" : "Pin edition"}
          </Button>
        )}
        {enabled && previous && (
          <Button
            size="xs"
            variant="default"
            leftSection={<RotateCcw size={13} />}
            disabled={busy || pins.some((p) => p.edition !== previous)}
            onClick={() =>
              setPreview({
                title: "Restore previous help?",
                button: "Roll back",
                description: `Switch to ${previousManifest ? editionLabel(previousManifest) : previous.slice(0, 12)} from this node’s local files. The current edition will stay available.`,
                affected,
                change: {
                  kind: "selection",
                  change: { action: "rollback", target, expected },
                },
              })
            }
          >
            Roll back
          </Button>
        )}
        <Button
          variant="subtle"
          color={enabled ? "gray" : "blue"}
          size="xs"
          disabled={busy}
          onClick={() =>
            enabled
              ? setPreview({
                  title: "Disable help for this installation?",
                  button: "Disable",
                  description:
                    "This installation will stop showing articles. Its selection and downloaded editions will be retained.",
                  affected,
                  change: {
                    kind: "selection",
                    change: { action: "disable", target, expected },
                  },
                })
              : change({
                  kind: "selection",
                  change: { action: "enable", target, expected },
                })
          }
        >
          {enabled ? "Disable here" : "Enable here"}
        </Button>
      </Group>
    </>
  );
}

export function HelpInstallationRow({
  row,
  ctl,
}: {
  row: HelpInstallation;
  ctl: HelpController;
}) {
  const { identity, status, lastCheckedAt } = row;
  const context = status?.context;
  const pinned =
    identity && matchingHelpPins(ctl.source.settings, identity).length > 0;
  return (
    <Stack component="article" aria-label={row.name} gap="xs">
      <Group justify="space-between" align="flex-start" gap="xs">
        <Box miw={0}>
          <Group gap="xs">
            <Text fw={600} size="sm" style={{ overflowWrap: "anywhere" }}>
              {row.name}
            </Text>
            {identity && (
              <Text size="sm">
                {identity.distribution}{" "}
                {identity.version ?? identity.commit?.slice(0, 10)}
              </Text>
            )}
            {context && (
              <Badge
                variant="light"
                color={
                  context.edition ? "teal" : row.enabled ? "orange" : "gray"
                }
              >
                {helpReasons[context.reason]}
              </Badge>
            )}
            {pinned && <Badge variant="outline">Pinned</Badge>}
          </Group>
          <Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
            {row.path}
          </Text>
        </Box>
        <Text size="xs" c="dimmed">
          {lastCheckedAt
            ? `Checked ${formatLocalDateTime(lastCheckedAt)}`
            : "Never checked"}
        </Text>
      </Group>
      {row.error && (
        <Text c="orange" size="sm">
          {row.error}
        </Text>
      )}
      {context?.edition && (
        <Anchor
          size="sm"
          w="fit-content"
          href={argumentHelpHref(null, context, ctl.activeNodeId)}
        >
          Open {context.provider} help · {context.version ?? "snapshot"} · r
          {context.revision}
        </Anchor>
      )}
      <InstallationActions row={row} ctl={ctl} />
    </Stack>
  );
}
