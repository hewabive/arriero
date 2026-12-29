import {
  type ArgumentDefault,
  HelpComponentSchema,
  type HelpComponent,
} from "@arriero/core";
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Group,
  Paper,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
} from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { listEngineArgumentReferences } from "../../api/client";
import { TouchSelect } from "../components/TouchCombobox";
import { useHashSubpath } from "../routing";
import { countLabel } from "../utils/plural";
import { formatLocalDateTime } from "../utils/time";
import { ArgumentDetailPanel } from "./ArgumentDetailPanel";
import { ArgumentReferenceList } from "./ArgumentReferenceList";
import { allFilterValue } from "./arguments-view-helpers";
import {
  useArgumentsView,
  type ArgumentsViewController,
} from "./use-arguments-view";
import { useActiveNode } from "../NodeContext";
import { argumentHelpHref } from "../utils/argument-links";
import { useHelpCopies } from "./use-help-component";
import { cpuBaseNotice, editionLabel } from "./help-labels";

function EngineReferenceSummary({ engineId }: { engineId: string }) {
  const queryClient = useQueryClient();
  const summariesQuery = useQuery({
    queryKey: ["engine-args-references"],
    queryFn: listEngineArgumentReferences,
    retry: false,
    refetchInterval: 60_000,
  });
  const summary = summariesQuery.data?.data.find(
    (item) => item.engineId === engineId,
  );
  const documented = summary?.documented ?? null;
  const lastDocumented = useRef<number | null>(null);

  useEffect(() => {
    if (documented === null) {
      return;
    }
    const previous = lastDocumented.current;
    lastDocumented.current = documented;
    if (previous === null || previous === documented) {
      return;
    }
    queryClient.invalidateQueries({
      queryKey: ["engine-args-reference", engineId],
    });
  }, [documented, engineId, queryClient]);

  if (!summary) {
    return null;
  }

  return (
    <Group gap="xs" wrap="wrap">
      {summary.entrypoint && (
        <Badge variant="outline">{summary.entrypoint}</Badge>
      )}
      {summary.total !== null && (
        <Badge variant="light">{countLabel(summary.total, "argument")}</Badge>
      )}
      <Badge color={summary.documented > 0 ? "teal" : "gray"} variant="light">
        {summary.documented} documented
      </Badge>
      {summary.commit && (
        <Badge color="gray" variant="outline">
          {summary.commit.slice(0, 12)}
        </Badge>
      )}
      {summary.updatedAt && (
        <Badge color="gray" variant="outline">
          reviewed {formatLocalDateTime(summary.updatedAt)}
        </Badge>
      )}
    </Group>
  );
}

function EngineSwitcher(props: {
  engineId: string | undefined;
  onChange: (engineId: string) => void;
}) {
  const referencesQuery = useQuery({
    queryKey: ["engine-args-references"],
    queryFn: listEngineArgumentReferences,
    retry: false,
    refetchInterval: 60_000,
  });
  const engines = [
    { value: "", label: "llama.cpp" },
    ...(referencesQuery.data?.data ?? []).map((summary) => ({
      value: summary.engineId,
      label: summary.displayName,
    })),
  ];
  if (props.engineId && !engines.some((it) => it.value === props.engineId)) {
    engines.push({ value: props.engineId, label: props.engineId });
  }
  if (engines.length < 2) {
    return null;
  }

  return (
    <SegmentedControl
      aria-label="Engine"
      className="args-engine-switcher"
      data={engines}
      value={props.engineId ?? ""}
      onChange={props.onChange}
      w="fit-content"
    />
  );
}

function EditionPicker({
  component,
  fm,
}: {
  component: HelpComponent;
  fm: ArgumentsViewController;
}) {
  const { activeNodeId } = useActiveNode();
  const copies = useHelpCopies(component, !fm.routeError);
  const { target, edition, arg } = fm.routeParams;
  const choices = new Map<string, string>();
  for (const copy of copies.data?.data ?? []) {
    if (!copy.manifest) continue;
    choices.set(
      copy.id,
      `${copy.provider === "local" ? "Local" : "Bundled"} · ${editionLabel(copy.manifest, copy.repository)} · ${copy.id.slice(0, 7)}`,
    );
  }
  if (edition && !choices.has(edition))
    choices.set(edition, `Edition ${edition.slice(0, 10)}`);
  return (
    <>
      {(fm.binaries.length > 0 || choices.size > 0 || target) && (
        <TouchSelect
          aria-label="Argument source"
          w={430}
          maw="100%"
          allowDeselect={false}
          data={[
            { value: "default", label: "Standalone reference" },
            ...fm.binaries.map((p) => ({
              value: "cli:" + p.id,
              label: "CLI · " + p.name,
            })),
            ...Array.from(choices, ([value, label]) => ({ value, label })),
          ]}
          value={fm.binary ? "cli:" + fm.binary.id : (edition ?? "default")}
          onChange={(value) => {
            if (!value) return;
            const cli = value.startsWith("cli:");
            fm.setSelected(cli ? value.slice(4) : null);
            const standalone = value === "default" || cli;
            if (standalone && fm.standalone) return;
            window.location.hash = argumentHelpHref(
              fm.selectedOption?.primaryName ?? arg,
              {
                component,
                edition: standalone ? null : value,
                target: standalone ? null : target,
              },
              activeNodeId,
            );
          }}
        />
      )}
      <Anchor size="sm" href={"#/components/" + component}>
        Manage help
      </Anchor>
      {copies.error && (
        <Text size="xs" c="orange">
          {copies.error.message}
        </Text>
      )}
    </>
  );
}

function SavedDefaultRow({
  item,
  fm,
}: {
  item: ArgumentDefault;
  fm: ArgumentsViewController;
}) {
  const [value, setValue] = useState(item.value);
  const busy = !fm.defaultsReady || fm.defaultsMutation.isPending;
  return (
    <Group gap="xs" wrap="wrap">
      <Text ff="monospace" size="sm">
        {item.key}
      </Text>
      <Badge variant="outline">{item.valueType}</Badge>
      {item.valueType !== "flag" && item.valueType !== "null" && (
        <>
          <TextInput
            size="xs"
            aria-label={"Default for " + item.key}
            value={value}
            disabled={busy}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
          <Button
            size="compact-xs"
            disabled={busy || value === item.value}
            onClick={() => fm.saveDefaultEntry(item.key, { ...item, value })}
          >
            Save
          </Button>
        </>
      )}
      <Button
        size="compact-xs"
        variant="subtle"
        disabled={busy}
        onClick={() => fm.saveDefaultEntry(item.key, null)}
      >
        Unpin
      </Button>
    </Group>
  );
}
function SavedDefaults({ fm }: { fm: ArgumentsViewController }) {
  if (fm.defaultsError)
    return <Alert color="red">{fm.defaultsError.message}</Alert>;
  if (!fm.argsCatalog || !fm.defaultsReady) return null;
  const missing = fm.instanceDefaultsSection.filter(
    (item) => !fm.options.some((o) => o.primaryName === item.key),
  );
  if (!missing.length) return null;
  return (
    <details>
      <summary>
        {countLabel(missing.length, "saved default")} outside this catalog
      </summary>
      <Stack gap="xs" mt="xs">
        {missing.map((item) => (
          <SavedDefaultRow
            key={item.key + "-" + item.valueType + "-" + item.value}
            item={item}
            fm={fm}
          />
        ))}
      </Stack>
    </details>
  );
}

export function ArgumentsView() {
  const [subpath, setSubpath] = useHashSubpath("args");
  const engineId = subpath.split("/")[0] || undefined;
  const { activeNodeId } = useActiveNode();
  return (
    <ArgumentsPage
      key={activeNodeId + ":" + engineId}
      engineId={engineId}
      setSubpath={setSubpath}
    />
  );
}

function ArgumentsPage({
  engineId,
  setSubpath,
}: {
  engineId: string | undefined;
  setSubpath: (value: string) => void;
}) {
  const fm = useArgumentsView(engineId);
  const component = HelpComponentSchema.safeParse(engineId ?? "llama.cpp").data;

  return (
    <Stack gap="md" className="args-view">
      <Group gap="sm">
        <EngineSwitcher engineId={engineId} onChange={setSubpath} />
        {component && !fm.routeError && (
          <EditionPicker component={component} fm={fm} />
        )}
      </Group>
      {fm.engineeringHelp?.edition && (
        <Group gap="xs">
          <Badge variant="outline">
            {fm.engineeringHelp.provider} ·{" "}
            {fm.engineeringHelp.version ?? "snapshot"} · revision{" "}
            {fm.engineeringHelp.revision}
          </Badge>
          {fm.engineeringHelp.reason === "exact" ||
          fm.engineeringHelp.reason === "compatible" ? (
            <Badge color="teal">{fm.engineeringHelp.reason} match</Badge>
          ) : fm.engineeringHelp.reason === "cpu-base" ? (
            <Text size="sm" c="yellow">
              {cpuBaseNotice}
            </Text>
          ) : fm.engineeringHelp.reason === "observed" ? (
            <Text size="sm" c="yellow">
              Local reference. The build’s help and CLI matched this edition.
              Runtime behavior is unverified.
            </Text>
          ) : (
            <Text size="sm" c="yellow">
              {fm.engineeringHelp.reason === "incompatible"
                ? "Reference only. This edition does not match the selected installation."
                : "Reference only. Compatibility with your installation is unverified."}
            </Text>
          )}
        </Group>
      )}
      {fm.routeError && <Alert color="orange">{fm.routeError}</Alert>}
      {!fm.routeError && fm.argsCatalogQuery.isError && (
        <Alert color="red" icon={<AlertTriangle size={18} />} variant="light">
          {(fm.argsCatalogQuery.error as Error).message}
        </Alert>
      )}

      {fm.standalone && fm.launcherError && (
        <Text size="xs" c="orange">
          {fm.launcherError.message}
        </Text>
      )}
      {fm.argsCatalog && !fm.engineeringHelp?.edition && (
        <Text size="sm" c="dimmed">
          {fm.argsCatalog.source.kind === "help"
            ? "Showing options from the selected binary."
            : fm.binary
              ? "Live CLI unavailable. Showing fallback options."
              : "Showing built-in argument controls."}{" "}
          {fm.engineeringHelp?.reason === "disabled"
            ? "Engineering help is disabled."
            : "Choose a local edition or open Manage help to install one."}
        </Text>
      )}
      <SavedDefaults fm={fm} />
      {engineId &&
        fm.standalone &&
        !fm.binary &&
        fm.engineeringHelp?.provider === "bundled" && (
          <EngineReferenceSummary key={engineId} engineId={engineId} />
        )}

      <Paper withBorder p="md" radius="sm">
        <Group justify="space-between" align="flex-end" wrap="wrap">
          <Group className="args-filter-controls" align="flex-end" gap="xs">
            <TextInput
              aria-label="Search arguments"
              label="Search"
              placeholder="name, category, help, env"
              value={fm.search}
              onChange={(event) => fm.setSearch(event.currentTarget.value)}
              className="search-input"
            />
            <TouchSelect
              aria-label="Argument category"
              label="Category"
              data={[
                { value: allFilterValue, label: "All categories" },
                ...fm.categories.map((item) => ({ value: item, label: item })),
              ]}
              value={fm.category}
              allowDeselect={false}
              searchable
              onChange={(value) => fm.setCategory(value ?? allFilterValue)}
              w={220}
            />
            <Select
              aria-label="Argument type"
              label="Type"
              data={[
                { value: allFilterValue, label: "All types" },
                ...fm.valueTypes.map((item) => ({ value: item, label: item })),
              ]}
              value={fm.valueType}
              allowDeselect={false}
              onChange={(value) => fm.setValueType(value ?? allFilterValue)}
              w={150}
            />
          </Group>
          <Group gap="lg" pb={4} wrap="wrap">
            <Switch
              label="Deprecated"
              checked={fm.showDeprecated}
              onChange={(event) =>
                fm.setShowDeprecated(event.currentTarget.checked)
              }
            />
            <Badge variant="light">
              {fm.filteredOptions.length}/{fm.options.length}
            </Badge>
          </Group>
        </Group>
      </Paper>

      <div className="args-reference-layout">
        <ArgumentReferenceList fm={fm} />
        <ArgumentDetailPanel fm={fm} />
      </div>
    </Stack>
  );
}
