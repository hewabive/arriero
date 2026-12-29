import {
  matchingHelpPins,
  helpRepositoryKey,
  helpRepositories,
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
import { useState } from "react";
import { Download, Pin, PinOff, RotateCcw, Search } from "lucide-react";

import { argumentHelpHref } from "../utils/argument-links";
import { formatLocalDateTime } from "../utils/time";
import {
  cpuBaseNotice,
  editionLabel,
  helpReasons,
  repositoryLabel,
  seriesLabel,
} from "./help-labels";
import type { HelpController } from "./use-help-component";
import { LlamaHelpComparison } from "./LlamaHelpComparison";

function pinSource(ctl: HelpController, id: string | null | undefined) {
  if (!ctl.source.settings.repositories) return;
  const repository = ctl.copies.find((copy) => copy.id === id)?.repository;
  return repository
    ? helpRepositoryKey(repository)
    : ctl.source.settings.pins.find((pin) => pin.edition === id)?.source;
}

function pinFor(
  row: HelpInstallation,
  ctl: HelpController,
): HelpSettings["pins"][number] | null {
  const { identity, status } = row;
  const edition = status?.context.edition;
  if (
    !identity?.distribution ||
    !edition ||
    status?.context.reason === "observed"
  )
    return null;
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
  const [choice, setChoice] = useState<string | null>(null);
  const repositories = helpRepositories(settings).filter(
    (item) => item.enabled !== false,
  );
  const selected =
    repositories.find(
      (r) => r.origin === (choice ?? status?.check?.repository?.origin),
    ) ?? repositories.find((r) => r.origin === settings.origin);
  if (!target || !identity || !expected) return null;
  const { context, previous, check, downloaded, review } = status;
  const release = check?.release;
  const standalone = check?.reason === "base" || check?.reason === "earlier";
  const installable =
    check?.reason === "exact" || check?.reason === "compatible";
  const scope = pinSource(ctl, context.edition);
  const pins = matchingHelpPins(settings, identity, scope);
  const previousPins = matchingHelpPins(
    settings,
    identity,
    pinSource(ctl, previous),
  );
  const showCheck =
    !check?.repository ||
    !selected ||
    check.repository.origin === selected.origin;
  const pin = pinFor(row, ctl);
  const offlineChoices =
    enabled && !settings.origin
      ? ctl.copies.flatMap(
          ({ id, manifest, repository, provider }, index, copies) => {
            if (
              provider !== "local" ||
              !manifest ||
              id === context.edition ||
              matchingHelpPins(settings, identity, pinSource(ctl, id)).some(
                (pin) => pin.edition !== id,
              ) ||
              copies.findIndex((copy) => copy.id === id) !== index
            )
              return [];
            const proposal = proposeHelpEdition(
              identity,
              [{ id, manifest }],
              null,
              settings.policy,
            );
            if (!proposal.edition) return [];
            const cpuBase = proposal.reason === "cpu-base";
            return [
              {
                value: id,
                cpuBase,
                label:
                  editionLabel(manifest, repository) +
                  " · " +
                  id.slice(0, 8) +
                  (cpuBase ? " · " + helpReasons["cpu-base"] : ""),
              },
            ];
          },
        )
      : [];
  const affected = ctl.installations
    .filter((item) => item.kind === row.kind && item.path === row.path)
    .map((item) => item.name);
  const previousCopy = ctl.copies.find((copy) => copy.id === previous);
  const previousManifest = previousCopy?.manifest;
  const previousMatch =
    previous && previousManifest && context.component === "vllm"
      ? proposeHelpEdition(
          identity,
          [{ id: previous, manifest: previousManifest }],
          null,
          settings.policy,
        )
      : null;
  function togglePin() {
    const matches = pins.length
      ? pins
      : pin
        ? [{ ...pin, ...(scope ? { source: scope } : {}) }]
        : [];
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
        : "Checks, activation and rollback will be limited to this edition within this collection for all installations of this target. Existing selections will stay in place.",
      affected: ctl.installations
        .filter(
          (item) =>
            item.identity &&
            matchingHelpPins(
              { ...settings, pins: matches },
              item.identity,
              scope,
            ).length,
        )
        .map((item) => item.name),
      change: { kind: "settings", source, settings: next },
    });
  }
  return (
    <>
      {enabled && check && showCheck && (
        <Paper p="sm" bg="var(--mantine-color-default-hover)" radius="sm">
          <Group justify="space-between" gap="sm">
            <Box>
              <Text size="sm" fw={500}>
                {release
                  ? release.id === context.edition
                    ? "Already active"
                    : editionLabel(release.manifest, check.repository)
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
              {standalone && (
                <Text size="xs" c="yellow">
                  {downloaded
                    ? "For reading only. Compare with the installed CLI to check local use."
                    : "No verified match. You can download this edition for reading."}
                </Text>
              )}
              {check.reason === "cpu-base" && (
                <Text size="xs" c="yellow">
                  {cpuBaseNotice}
                </Text>
              )}
            </Box>
            {release &&
              review &&
              release.id !== context.edition &&
              (downloaded && standalone ? (
                <Anchor
                  size="sm"
                  href={argumentHelpHref(
                    null,
                    {
                      component: context.component,
                      edition: release.id,
                      target: null,
                    },
                    ctl.activeNodeId,
                  )}
                >
                  Open standalone reference
                </Anchor>
              ) : downloaded ? (
                <Button
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    setPreview({
                      title: "Activate this edition?",
                      button: "Activate",
                      description: `${editionLabel(release.manifest, check.repository)} will become active for ${row.path}. ${check.reason === "cpu-base" ? cpuBaseNotice + " " : ""}${context.edition ? "The current edition will be kept for rollback. " : ""}The engine will keep running.`,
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
                <Group gap="xs">
                  {installable && (
                    <Button
                      size="xs"
                      disabled={busy}
                      leftSection={<Download size={14} />}
                      onClick={() => {
                        const install = {
                          kind: "job" as const,
                          operation: {
                            action: "install" as const,
                            target,
                            review,
                            edition: release.id,
                          },
                        };
                        if (affected.length === 1 && !context.edition)
                          change(install);
                        else
                          setPreview({
                            title: "Install and activate help?",
                            button: "Install and activate",
                            description: `${editionLabel(release.manifest, check.repository)} will become active for ${row.path}. ${context.edition ? "The current edition will be kept for rollback. " : ""}The engine will keep running.`,
                            affected,
                            change: install,
                          });
                      }}
                    >
                      Install and activate
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant={installable ? "default" : "light"}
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
                    {standalone
                      ? "Download for reading"
                      : installable
                        ? "Download only"
                        : "Download"}
                  </Button>
                </Group>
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
                description: `Use ${choice.label} from this node’s files for ${row.path}.${choice.cpuBase ? " " + cpuBaseNotice : ""}`,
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
        {enabled && settings.origin && repositories.length > 1 && (
          <Select
            size="xs"
            w={295}
            maw="100%"
            aria-label="Repository for this check"
            allowDeselect={false}
            disabled={busy}
            value={selected?.origin ?? null}
            onChange={setChoice}
            data={repositories.map((r) => ({
              value: r.origin,
              label: repositoryLabel(r),
            }))}
          />
        )}
        {enabled && settings.origin && selected && (
          <Button
            variant="light"
            size="xs"
            leftSection={<Search size={14} />}
            disabled={busy}
            onClick={() =>
              change({
                kind: "job",
                operation: {
                  action: "check",
                  target,
                  source: helpRepositoryKey(selected),
                },
              })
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
            disabled={
              busy ||
              previousMatch?.edition === null ||
              previousPins.some((p) => p.edition !== previous)
            }
            onClick={() =>
              setPreview({
                title: "Restore previous help?",
                button: "Roll back",
                description: `Switch to ${previousManifest ? editionLabel(previousManifest, previousCopy?.repository) : previous.slice(0, 12)} from this node’s local files. ${previousMatch?.reason === "cpu-base" ? cpuBaseNotice + " " : ""}The current edition will stay available.`,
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
      {enabled && target.kind === "llama-server" && (
        <LlamaHelpComparison
          key={selected?.origin ?? "offline"}
          row={row}
          ctl={ctl}
          showCheck={showCheck}
          affected={affected}
        />
      )}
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
    identity &&
    matchingHelpPins(
      ctl.source.settings,
      identity,
      pinSource(ctl, context?.edition),
    ).length > 0;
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
                  context.reason === "observed" || context.reason === "cpu-base"
                    ? "yellow"
                    : context.edition
                      ? "teal"
                      : row.enabled
                        ? "orange"
                        : "gray"
                }
              >
                {context.reason === "incompatible" ||
                context.reason === "missing"
                  ? "No active edition"
                  : helpReasons[context.reason]}
              </Badge>
            )}
            {pinned && <Badge variant="outline">Pinned</Badge>}
          </Group>
          {identity?.baseRelease && identity.commit && (
            <Text size="xs" style={{ overflowWrap: "anywhere" }}>
              Build {identity.commit.slice(0, 10)} ·{" "}
              {identity.baseRelease.distance === 0
                ? `Tagged ${identity.baseRelease.tag}`
                : `Based on ${identity.baseRelease.tag} (${identity.baseRelease.commit.slice(0, 10)})`}
            </Text>
          )}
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
          Open {context.provider === "bundled" ? "legacy" : context.provider}{" "}
          help · {context.version ?? "snapshot"} · r{context.revision}
          {context.series ? " · " + seriesLabel(context.series) : ""}
        </Anchor>
      )}
      <InstallationActions row={row} ctl={ctl} />
    </Stack>
  );
}
