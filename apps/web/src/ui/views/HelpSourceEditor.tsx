import {
  HelpSettingsSchema,
  helpRepositories,
  helpRepositoryKey,
  HelpInspectSchema,
  type HelpRepositorySpec,
  type HelpSource,
} from "@arriero/core";
import {
  ActionIcon,
  Alert,
  Box,
  Button,
  Group,
  Modal,
  Paper,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
} from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { inspectHelpRepository } from "../../api/client";
import { helpNames, repositoryLabel, seriesLabel } from "./help-labels";
import type { HelpController } from "./use-help-component";

export function HelpSourceEditor({
  ctl,
  source,
}: {
  ctl: HelpController;
  source: HelpSource;
}) {
  const { component, settings } = source;
  const [repositories, setRepositories] = useState(() =>
    helpRepositories(settings),
  );
  const [preferred, setPreferred] = useState(settings.origin);
  const [pins, setPins] = useState(() =>
    settings.pins.map((pin) =>
      !settings.repositories && settings.origin
        ? { ...pin, source: settings.origin }
        : pin,
    ),
  );
  const [policy, setPolicy] = useState(settings.policy);
  const suggested =
    "https://github.com/hewabive/" +
    component.replace(".", "-") +
    "-help-ru.git";
  const firstSource =
    !helpRepositories(settings).length && !repositories.length && !pins.length;
  const [url, setUrl] = useState(firstSource ? suggested : "");
  const origin = url.trim();
  const inspect = useMutation({
    mutationFn: (address: string) => inspectHelpRepository(component, address),
  });
  const candidate =
    inspect.data?.data.origin === origin ? inspect.data.data : null;
  const replacement = candidate
    ? repositories.find(
        (r) => helpRepositoryKey(r) === helpRepositoryKey(candidate),
      )
    : null;
  const existing = repositories.find((r) => r.origin === origin);
  const valid = HelpSettingsSchema.safeParse({
    ...settings,
    origin: preferred,
    repositories,
    policy,
    pins,
  });
  const pending = inspect.isPending || ctl.busy;
  function edit(value: string) {
    setUrl(value);
    inspect.reset();
  }
  function add() {
    if (!candidate) return;
    if (firstSource) {
      ctl.change({
        kind: "settings",
        source,
        settings: { ...settings, origin, repositories: [candidate], policy },
      });
      return;
    }
    const previous = existing ?? replacement;
    const next = repositories.filter((item) => item !== previous);
    setRepositories([
      ...next,
      previous?.enabled === false
        ? { ...candidate, enabled: false }
        : candidate,
    ]);
    if (previous?.origin === preferred || (!repositories.length && !preferred))
      setPreferred(origin);
    if (previous && !previous.series) {
      setPins((items) =>
        items.map((pin) =>
          pin.source === previous.origin
            ? { ...pin, source: helpRepositoryKey(candidate) }
            : pin,
        ),
      );
    }
    edit("");
  }
  function remove(repository: HelpRepositorySpec) {
    setRepositories((items) => items.filter((item) => item !== repository));
    if (preferred === repository.origin) setPreferred(null);
  }
  return (
    <Modal
      opened
      title={helpNames[component] + " help repositories"}
      onClose={() => ctl.setEditing(null)}
      size="lg"
    >
      <Stack gap="md">
        {repositories.map((r) => (
          <Paper key={r.origin} p="sm" withBorder>
            <Group justify="space-between" align="flex-start" wrap="nowrap">
              <Box miw={0} style={{ overflowWrap: "anywhere" }}>
                <Text fw={600} size="sm">
                  {r.series
                    ? seriesLabel(r.series)
                    : "Legacy repository · Language unknown"}
                </Text>
                <Text size="xs" c="dimmed">
                  {r.origin}
                </Text>
                {r.series && (
                  <Text size="xs" c="dimmed">
                    {r.series.id} · Protocol {r.series.protocol}
                  </Text>
                )}
                <Switch
                  mt="xs"
                  size="xs"
                  label="Updates"
                  aria-label={"Updates for " + r.origin}
                  checked={r.enabled !== false}
                  disabled={pending}
                  onChange={() => {
                    setRepositories((items) =>
                      items.map((item) =>
                        item === r
                          ? { ...item, enabled: item.enabled === false }
                          : item,
                      ),
                    );
                    if (preferred === r.origin && r.enabled !== false)
                      setPreferred(null);
                  }}
                />
              </Box>
              <Group gap="xs" wrap="nowrap">
                <Button
                  size="compact-xs"
                  variant="subtle"
                  disabled={pending}
                  onClick={() => edit(r.origin)}
                >
                  Review
                </Button>
                <ActionIcon
                  variant="subtle"
                  color="red"
                  aria-label={"Remove " + r.origin}
                  disabled={pending}
                  onClick={() => remove(r)}
                >
                  <Trash2 size={15} />
                </ActionIcon>
              </Group>
            </Group>
          </Paper>
        ))}
        <Stack gap="xs">
          <TextInput
            label="Add or review a repository"
            description="Review the suggested Russian repository or enter a trusted HTTPS, SSH or file:/// Git URL. Inspect contacts this repository from the selected node."
            placeholder="https://host/engine-help.git"
            value={url}
            onChange={(event) => edit(event.currentTarget.value)}
            disabled={pending}
          />
          <Group justify="space-between">
            <Button
              size="compact-xs"
              variant="subtle"
              disabled={pending}
              onClick={() => edit(suggested)}
            >
              Use hewabive URL · Russian
            </Button>
            <Button
              size="xs"
              variant="light"
              loading={inspect.isPending}
              disabled={
                pending ||
                !settings.enabled ||
                !HelpInspectSchema.safeParse({ origin }).success
              }
              onClick={() => inspect.mutate(origin)}
            >
              Inspect repository
            </Button>
          </Group>
          {inspect.error && <Alert color="red">{inspect.error.message}</Alert>}
          {candidate && (
            <Paper withBorder p="sm">
              <Stack gap="xs">
                <Text size="sm" fw={600}>
                  {candidate.series
                    ? seriesLabel(candidate.series)
                    : "Legacy repository · Language unknown"}
                </Text>
                <Text size="xs" c="dimmed">
                  {candidate.series
                    ? candidate.series.id +
                      " · Protocol " +
                      candidate.series.protocol
                    : "No series.json. This source is identified by URL."}
                </Text>
                {replacement && replacement.origin !== origin && (
                  <Text size="sm">
                    This replaces the URL for this collection. Verify that you
                    trust the new mirror.
                  </Text>
                )}
                {existing?.series &&
                existing.series.id !== candidate.series?.id ? (
                  <Text size="sm" c="orange">
                    The collection ID changed. Remove the old repository before
                    adding this one.
                  </Text>
                ) : (
                  <Button
                    size="xs"
                    variant="light"
                    disabled={pending}
                    onClick={add}
                  >
                    {firstSource
                      ? "Add as default and save"
                      : existing || replacement
                        ? "Accept changes"
                        : "Add repository"}
                  </Button>
                )}
              </Stack>
            </Paper>
          )}
        </Stack>
        {!firstSource && (
          <Select
            label="Default for update checks"
            value={preferred ?? ""}
            allowDeselect={false}
            data={[
              { value: "", label: "Local editions only" },
              ...repositories
                .filter((r) => r.enabled !== false)
                .map((r) => ({
                  value: r.origin,
                  label: repositoryLabel(r),
                })),
            ]}
            onChange={(value) => setPreferred(value || null)}
          />
        )}
        <Select
          label="Match policy"
          allowDeselect={false}
          data={[
            {
              value: "compatible",
              label:
                component === "vllm"
                  ? "Exact, compatible and CPU base releases"
                  : "Exact and explicitly compatible targets",
            },
            { value: "exact", label: "Exact targets only" },
          ]}
          value={policy}
          onChange={(value) =>
            setPolicy(value === "exact" ? "exact" : "compatible")
          }
        />
        <Text size="sm" c="dimmed">
          This policy applies to every {helpNames[component]} installation on
          this node. Switching to exact matches hides compatible-only articles.
          {component === "vllm" &&
            " For X.Y.Z+cpu, a base X.Y.Z edition requires explicit activation and is hidden in exact mode."}
          Pausing updates or removing a repository keeps its pins, selected
          editions and downloaded articles.
        </Text>
        {!valid.success && (
          <Text c="red" size="sm">
            {valid.error.issues[0]?.message}
          </Text>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={() => ctl.setEditing(null)}>
            Cancel
          </Button>
          {!firstSource && (
            <Button
              disabled={pending || !!origin || !valid.success}
              loading={ctl.saving}
              onClick={() =>
                valid.success &&
                ctl.change({ kind: "settings", source, settings: valid.data })
              }
            >
              Save sources
            </Button>
          )}
        </Group>
      </Stack>
    </Modal>
  );
}
