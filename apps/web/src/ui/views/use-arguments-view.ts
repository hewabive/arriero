import {
  argumentDefaultsSection,
  pathCatalogBinaryEngineKind,
  type ArgumentDefault,
  type ArgumentOption,
} from "@arriero/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import {
  getEngineArgumentDoc,
  getEngineArgumentReference,
  getLlamaArguments,
  listPathCatalog,
  getLlamaArgumentDefaults,
  updateLlamaArgumentDefaults,
} from "../../api/client";
import { displayEngineeringMarkdown } from "../components/EngineeringMarkdown";
import { argumentDefaultFromOption } from "../utils/argument-defaults";
import { useActiveNode } from "../NodeContext";
import {
  articleLinks,
  readArgumentHelpRouteParams,
} from "../utils/argument-links";
import {
  allFilterValue,
  canUseAsInstanceDefault,
  defaultDraftKey,
  defaultUnavailableMessage,
  emptyArgumentDefaults,
  findInstanceDefault,
  findOptionByRouteArg,
  optionSearchText,
  upsertDefault,
  validateArgumentDefault,
} from "./arguments-view-helpers";
import { notifyError } from "../utils/notify";

export function useArgumentsView(engineId?: string) {
  const queryClient = useQueryClient();
  const [routeParams, setRouteParams] = useState(() =>
    readArgumentHelpRouteParams(),
  );
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState(allFilterValue);
  const [valueType, setValueType] = useState(allFilterValue);
  const [showDeprecated, setShowDeprecated] = useState(false);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [defaultValueDrafts, setDefaultValueDrafts] = useState<
    Record<string, string>
  >({});

  const { activeNodeId } = useActiveNode();
  const wrongNode =
    routeParams.node !== null && routeParams.node !== activeNodeId;
  const routeError = wrongNode
    ? "This link belongs to another node. Switch to that node to open the pinned edition."
    : routeParams.invalid
      ? "Invalid installation link. Refresh the argument catalog."
      : null;
  const standalone = !routeParams.target && !routeParams.edition;
  const [selected, setSelected] = useState<string | null>(null);
  const launchers = useQuery({
    queryKey: ["path-catalog", "binary", "arguments", activeNodeId],
    queryFn: () => listPathCatalog("binary"),
    enabled: !routeError,
    retry: false,
  });
  const binaries = (launchers.data?.data ?? []).filter(
    (p) => pathCatalogBinaryEngineKind(p) === (engineId ?? "llama-server"),
  );
  const binary = standalone
    ? binaries.find((p) => p.id === selected)
    : undefined;
  const argsCatalogQuery = useQuery({
    queryKey: [
      "engine-args-reference",
      engineId ?? "llama.cpp",
      activeNodeId,
      routeParams.target,
      routeParams.edition,
      binary?.id,
      binary?.path,
    ],
    queryFn: () =>
      binary
        ? getLlamaArguments(binary.path, {
            kind: pathCatalogBinaryEngineKind(binary),
            refId: binary.id,
          })
        : getEngineArgumentReference(engineId, routeParams),
    enabled: !routeError,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  const argsCatalog =
    routeError || argsCatalogQuery.isError
      ? undefined
      : argsCatalogQuery.data?.data;
  const engineeringHelp = argsCatalog?.engineeringHelp;
  const options = argsCatalog?.options ?? [];
  const categories = useMemo(
    () =>
      Array.from(new Set(options.map((option) => option.category)))
        .filter(Boolean)
        .sort((left, right) => left.localeCompare(right)),
    [options],
  );
  const valueTypes = useMemo(
    () =>
      Array.from(new Set(options.map((option) => option.valueType))).sort(
        (left, right) => left.localeCompare(right),
      ),
    [options],
  );
  const filteredOptions = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase();
    const candidates = options.filter((option) => {
      if (!showDeprecated && option.deprecated) {
        return false;
      }
      if (category !== allFilterValue && option.category !== category) {
        return false;
      }
      if (valueType !== allFilterValue && option.valueType !== valueType) {
        return false;
      }
      return true;
    });
    if (!normalizedSearch) {
      return candidates;
    }
    const exactMatches = candidates.filter((option) =>
      [option.primaryName, ...option.names].some(
        (name) => name.toLowerCase() === normalizedSearch,
      ),
    );
    if (exactMatches.length > 0) {
      return exactMatches;
    }
    return candidates.filter((option) =>
      optionSearchText(option).includes(normalizedSearch),
    );
  }, [category, options, search, showDeprecated, valueType]);
  const selectedOption =
    options.find((option) => option.primaryName === selectedName) ?? null;
  const articleName =
    selectedOption?.doc.primaryName ?? selectedOption?.primaryName;
  const selectedDocQuery = useQuery({
    queryKey: [
      "argument-doc",
      activeNodeId,
      engineId ?? "llama.cpp",
      engineeringHelp?.target,
      engineeringHelp?.edition,
      articleName,
    ],
    queryFn: () =>
      getEngineArgumentDoc(engineId, articleName!, engineeringHelp!),
    enabled: !!(
      articleName &&
      engineeringHelp?.edition &&
      selectedOption?.doc.exists
    ),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const selectedDoc = selectedDocQuery.isError
    ? undefined
    : selectedDocQuery.data?.data;
  const links = useMemo(
    () => articleLinks(options, engineeringHelp, activeNodeId),
    [options, engineeringHelp, activeNodeId],
  );
  const related = selectedDoc?.frontmatter.related;
  const relatedLinks = Array.isArray(related)
    ? related.flatMap((name) => {
        const href = typeof name === "string" ? links.get(name) : null;
        return href ? [{ name: String(name), href }] : [];
      })
    : [];
  const argumentDefaultsQuery = useQuery({
    queryKey: ["llama-arg-defaults"],
    queryFn: getLlamaArgumentDefaults,
    staleTime: 60_000,
  });
  const argumentDefaults =
    argumentDefaultsQuery.data?.data ?? emptyArgumentDefaults;
  const instanceDefaultsSection = argumentDefaultsSection(
    argumentDefaults,
    engineId ?? null,
  );
  const selectedInstanceDefault = selectedOption
    ? findInstanceDefault(instanceDefaultsSection, selectedOption)
    : null;

  useEffect(() => {
    const onHashChange = () => setRouteParams(readArgumentHelpRouteParams());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    const routeArg = routeParams.arg;
    if (!routeArg) {
      return;
    }

    setCategory(allFilterValue);
    setValueType(allFilterValue);

    const match = findOptionByRouteArg(options, routeArg);
    if (!match) {
      setSearch(routeArg);
      return;
    }

    if (match.deprecated) {
      setShowDeprecated(true);
    }
    setSearch(match.primaryName);
    setSelectedName(match.primaryName);
  }, [options, routeParams.arg, routeParams.edition]);

  useEffect(() => {
    if (filteredOptions.length === 0) {
      setSelectedName(null);
      return;
    }
    if (
      !selectedName ||
      !filteredOptions.some((option) => option.primaryName === selectedName)
    ) {
      setSelectedName(filteredOptions[0]?.primaryName ?? null);
    }
  }, [filteredOptions, selectedName]);

  useEffect(() => {
    if (!selectedOption) {
      return;
    }

    setDefaultValueDrafts((current) => {
      const suggested = argumentDefaultFromOption(selectedOption);
      const saved = findInstanceDefault(
        instanceDefaultsSection,
        selectedOption,
      );
      const key = defaultDraftKey(suggested.key);
      return {
        ...current,
        [key]: saved?.value ?? current[key] ?? suggested.value,
      };
    });
  }, [
    selectedOption?.primaryName,
    selectedInstanceDefault?.value,
    selectedInstanceDefault?.valueType,
  ]);

  const defaultsMutation = useMutation({
    mutationFn: updateLlamaArgumentDefaults,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["llama-arg-defaults"] });
      notifications.show({
        message: "Default arguments saved",
      });
    },
    onError: notifyError("Default arguments save failed"),
  });

  function selectArgument(option: ArgumentOption) {
    setSelectedName(option.primaryName);
  }

  function copyArgumentName() {
    if (!selectedOption) {
      return;
    }
    navigator.clipboard
      .writeText(selectedOption.primaryName)
      .then(() =>
        notifications.show({
          title: "Argument copied",
          message: selectedOption.primaryName,
        }),
      )
      .catch(notifyError("Copy failed"));
  }

  function saveDefaultEntry(key: string, next: ArgumentDefault | null) {
    if (
      !argumentDefaultsQuery.data ||
      argumentDefaultsQuery.isError ||
      defaultsMutation.isPending
    )
      return;
    if (next) {
      const error = validateArgumentDefault(next);
      if (error) {
        notifications.show({
          color: "yellow",
          title: "Check the saved value",
          message: error,
        });
        return;
      }
    }
    const nextSection = next
      ? upsertDefault(instanceDefaultsSection, next)
      : instanceDefaultsSection.filter((item) => item.key !== key);
    defaultsMutation.mutate(
      engineId
        ? {
            ...argumentDefaults,
            engines: { ...argumentDefaults.engines, [engineId]: nextSection },
          }
        : { ...argumentDefaults, instance: nextSection },
    );
  }

  function saveInstanceDefault(
    enabled: boolean,
    patch?: Partial<ArgumentDefault>,
  ) {
    if (!selectedOption) {
      return;
    }
    if (!canUseAsInstanceDefault(selectedOption)) {
      notifications.show({
        color: "yellow",
        title: "Default argument is not applicable",
        message: "This option cannot be passed as a CLI argument.",
      });
      return;
    }
    const base = argumentDefaultFromOption(selectedOption);
    const current = findInstanceDefault(
      instanceDefaultsSection,
      selectedOption,
    );
    const nextDefault = { ...base, ...current, ...patch };
    saveDefaultEntry(base.key, enabled ? nextDefault : null);
  }

  const selectedDefaultUnavailableMessage = selectedOption
    ? defaultUnavailableMessage(selectedOption)
    : null;
  const visibleEngineeringMarkdown =
    selectedDoc && selectedDoc.exists && selectedOption
      ? displayEngineeringMarkdown({
          markdown: selectedDoc.markdown,
          locale: engineeringHelp?.series?.locale,
          primaryName: selectedOption.primaryName,
          title: selectedDoc.title,
        })
      : "";

  return {
    search,
    links,
    relatedLinks,
    engineeringHelp,
    routeParams,
    routeError,
    standalone,
    binaries,
    binary,
    setSelected,
    launcherError: launchers.error,
    saveDefaultEntry,
    defaultsReady:
      !!argumentDefaultsQuery.data && !argumentDefaultsQuery.isError,
    defaultsError: argumentDefaultsQuery.error,
    setSearch,
    category,
    setCategory,
    valueType,
    setValueType,
    showDeprecated,
    setShowDeprecated,
    defaultValueDrafts,
    setDefaultValueDrafts,
    argsCatalogQuery,
    argsCatalog,
    options,
    categories,
    valueTypes,
    filteredOptions,
    selectedOption,
    selectedDocQuery,
    selectedDoc,
    instanceDefaultsSection,
    selectedInstanceDefault,
    defaultsMutation,
    selectArgument,
    copyArgumentName,
    saveInstanceDefault,
    selectedDefaultUnavailableMessage,
    visibleEngineeringMarkdown,
  };
}

export type ArgumentsViewController = ReturnType<typeof useArgumentsView>;
