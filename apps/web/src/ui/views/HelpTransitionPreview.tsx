import type {
  HelpComponent,
  HelpTransition,
  HelpTransitionCheck,
} from "@arriero/core";
import {
  Alert,
  Badge,
  Button,
  Divider,
  Group,
  Loader,
  Modal,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { previewHelpTransition } from "../../api/client";
import { countLabel } from "../utils/plural";
import {
  editionLabel,
  helpNames,
  helpReasons,
  seriesLabel,
} from "./help-labels";

function Equivalent({ report }: { report: HelpTransition }) {
  const { equivalent, repository } = report;
  if ("release" in equivalent) {
    const { release } = equivalent;
    return (
      <Stack gap={4}>
        <Group gap="xs">
          <Badge color={equivalent.status === "local" ? "teal" : "blue"}>
            {equivalent.status === "local"
              ? "Verified on disk"
              : "Verified in repository"}
          </Badge>
          <Text size="sm">
            {editionLabel(release.manifest, repository ?? undefined)}
          </Text>
        </Group>
        <Text size="sm">
          The articles and source snapshot match.
          {equivalent.status === "remote" &&
            " This package has not been installed."}{" "}
          Check for updates before activating. The publisher may offer a newer
          revision with edits.
        </Text>
        <Text ff="monospace" size="xs" c="dimmed">
          {release.id}
        </Text>
      </Stack>
    );
  }
  const messages = {
    disabled: "Help is disabled. Saved selections and pins are still listed.",
    "no-bundle": "No readable bundled edition to compare.",
    "no-source":
      "The bundle is in Russian. Comparing identical content requires a reviewed Russian default repository. Review other translations separately.",
    unchecked:
      "No verified copy of this revision from the default collection was found on disk.",
    unverified:
      "The local copy or its publication record could not be verified. Inspect it before switching.",
    ambiguous:
      "Multiple packages claim the same contents. Review the collection before choosing one.",
    "not-found":
      "The collection has no identical edition. Review a different revision separately.",
  };
  return <Text size="sm">{messages[equivalent.status]}</Text>;
}

function selectionLabel(
  row: HelpTransition["installations"][number],
  local: Set<string>,
) {
  if (row.reason === "unavailable") return "Unavailable";
  if (row.reason === "disabled") return "Disabled";
  if (!row.current) return "No active edition";
  if (!row.selected) return "Bundled default";
  return local.has(row.current) ? "Local selection" : "Bundled selection";
}

function Impact({ report }: { report: HelpTransition }) {
  const {
    enabled,
    bundled,
    invalidBundle,
    invalidSelections,
    installations,
    references,
    pins,
    equivalent,
  } = report;
  const local = new Set(
    references
      .filter((item) => item.availability === "local")
      .map((item) => item.id),
  );
  const affected = references.filter(
    (item) => item.uses.length && !local.has(item.id),
  );
  return (
    <Stack gap="sm" style={{ overflowWrap: "anywhere" }}>
      {!enabled && (
        <Alert color="gray">
          This source is disabled. Launchers were not probed.
        </Alert>
      )}
      {invalidSelections && (
        <Alert color="red">
          Some saved selections are unreadable. Check them before removing any
          files.
        </Alert>
      )}
      <Title order={4}>Installations</Title>
      {!installations.length && (
        <Text size="sm">No registered launchers on this node.</Text>
      )}
      {installations.map((row) => {
        const { reason, current, selected, previous } = row;
        const needsSelection = current && (!selected || !local.has(current));
        const blocked =
          row.pins.length > 0 &&
          (!("release" in equivalent) ||
            row.pins.some((id) => id !== equivalent.release.id));
        return (
          <Stack gap={3} key={row.refId}>
            <Group gap="xs">
              <Text size="sm" fw={600}>
                {row.name}
              </Text>
              <Badge
                variant="light"
                color={
                  reason === "disabled"
                    ? "gray"
                    : needsSelection || !current
                      ? "orange"
                      : "teal"
                }
              >
                {selectionLabel(row, local)}
              </Badge>
            </Group>
            <Text size="xs" c="dimmed">
              {row.path}
            </Text>
            {reason !== "disabled" && (
              <Text size="sm">
                {row.version && row.version + " · "}
                {reason === "unavailable"
                  ? "Check the launcher and saved selection."
                  : helpReasons[reason]}
                {current && " · " + current.slice(0, 12)}
              </Text>
            )}
            {needsSelection && (
              <Text size="sm" c="orange">
                {blocked
                  ? "Review the pin before changing editions."
                  : "Explicitly activate a local edition to keep articles attached."}
              </Text>
            )}
            {selected && selected !== current && (
              <Text size="sm">Saved choice · {selected.slice(0, 12)}</Text>
            )}
            {previous && (
              <Text size="sm" c={local.has(previous) ? "dimmed" : "orange"}>
                {local.has(previous)
                  ? "Previous copy stays on disk"
                  : "Rollback would be unavailable"}{" "}
                · {previous.slice(0, 12)}
              </Text>
            )}
          </Stack>
        );
      })}
      <Divider />
      <Title order={4}>Standalone reading and saved links</Title>
      {invalidBundle ? (
        <Alert color="red">
          The bundled files are invalid. Restore them before comparing editions.
        </Alert>
      ) : !bundled ? (
        <Text size="sm">No bundled edition is present.</Text>
      ) : (
        <>
          <Text size="sm">
            {editionLabel(bundled.manifest)} · {bundled.id.slice(0, 12)}
          </Text>
          <Text size="sm">
            The legacy edition remains available by ID.
            {local.has(bundled.id)
              ? " A local copy has the same ID, so links to that ID can still resolve."
              : " Removing the legacy files would break links to this ID. Save new links after choosing an external copy, even if the articles match."}
          </Text>
        </>
      )}
      {affected.length > 0 && (
        <Stack gap={3}>
          <Text size="sm" fw={600} c="orange">
            Saved references without a valid local copy
          </Text>
          {affected.map(({ id, uses, availability }) => (
            <Text size="sm" key={id} title={id}>
              {id.slice(0, 12)} · {uses.join(", ")} · {availability}
            </Text>
          ))}
        </Stack>
      )}
      {pins.length > 0 && (
        <details>
          <summary>{countLabel(pins.length, "pin")}</summary>
          {pins.map((pin) => (
            <Text key={JSON.stringify(pin)} size="sm">
              {pin.source && pin.source + " · "}
              {"version" in pin ? pin.version : pin.commit} · {pin.edition}
            </Text>
          ))}
        </details>
      )}
      <Divider />
      <Title order={4}>Matching publication</Title>
      <Equivalent report={report} />
    </Stack>
  );
}

export function HelpTransitionPreview({
  component,
  busy,
}: {
  component: HelpComponent;
  busy: boolean;
}) {
  const [opened, setOpened] = useState(false);
  const [report, setReport] = useState<HelpTransition | null>(null);
  const preview = useMutation({
    mutationFn: (check: HelpTransitionCheck | undefined) =>
      previewHelpTransition(component, check),
    onSuccess: ({ data }) => setReport(data),
  });
  const series = report?.repository?.series;
  return (
    <>
      <Button
        size="xs"
        variant="default"
        disabled={busy || preview.isPending}
        onClick={() => {
          setReport(null);
          setOpened(true);
          preview.mutate(undefined);
        }}
      >
        Check legacy references
      </Button>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        size="lg"
        title={helpNames[component] + " legacy references"}
      >
        <Stack>
          <Text size="sm" c="dimmed">
            This preview shows which selections, pins and links would be
            affected if legacy files were removed from this node.
          </Text>
          {preview.isPending && (
            <Group>
              <Loader size="xs" />
              {preview.variables
                ? "Verifying publication…"
                : "Reading local help…"}
            </Group>
          )}
          {preview.error && (
            <Alert color="red">
              {preview.error.message}
              {report && " Showing the last local preview."}
            </Alert>
          )}
          {report && <Impact report={report} />}
          {report?.enabled &&
            report.bundled &&
            series &&
            !preview.variables && (
              <Stack gap="xs">
                <Text size="sm" c="dimmed" style={{ overflowWrap: "anywhere" }}>
                  Verify against {seriesLabel(series)} using a temporary
                  download from {report.repository?.origin}.
                </Text>
                <Group>
                  <Button
                    size="xs"
                    disabled={busy}
                    onClick={() =>
                      preview.mutate({
                        revision: report.revision,
                        bundled: report.bundled!.id,
                      })
                    }
                  >
                    Verify in repository
                  </Button>
                </Group>
              </Stack>
            )}
          <Group justify="end">
            {preview.error && (
              <Button
                variant="default"
                onClick={() => preview.mutate(undefined)}
              >
                Reload local preview
              </Button>
            )}
            <Button variant="default" onClick={() => setOpened(false)}>
              Close
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
