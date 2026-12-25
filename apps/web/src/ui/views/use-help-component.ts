import type {
  HelpComponent,
  HelpJob,
  HelpOperation,
  HelpSelectionChange,
  HelpSettings,
  HelpSource,
} from "@arriero/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  ApiError,
  cancelHelpJob,
  changeHelpSelection,
  latestHelpJob,
  listHelpCopies,
  listHelpInstallations,
  removeHelpCopy,
  saveHelpSource,
  startHelpJob,
} from "../../api/client";
import { useActiveNode } from "../NodeContext";
import { notifyError } from "../utils/notify";

type Change =
  | { kind: "settings"; source: HelpSource; settings: HelpSettings }
  | { kind: "selection"; change: HelpSelectionChange }
  | { kind: "job"; operation: HelpOperation }
  | { kind: "cancel"; id: string }
  | { kind: "remove"; id: string };

type Preview = {
  title: string;
  button: string;
  description: string;
  affected: string[];
  change: Change;
  danger?: boolean;
};

export function useHelpCopies(component: HelpComponent, enabled = true) {
  const { activeNodeId } = useActiveNode();
  return useQuery({
    queryKey: ["help", activeNodeId, component, "editions"],
    queryFn: () => listHelpCopies(component),
    enabled,
    retry: false,
  });
}

export function useHelpComponent(source: HelpSource) {
  const { activeNodeId } = useActiveNode();
  const client = useQueryClient();
  const { component, settings } = source;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [editing, setEditing] = useState<HelpSource | null>(null);
  const key = ["help", activeNodeId, component];
  const jobsKey = ["help-job", activeNodeId, component];
  const copies = useHelpCopies(component, settings.enabled);
  const installations = useQuery({
    queryKey: [...key, "installations"],
    queryFn: () => listHelpInstallations(component),
    enabled: settings.enabled,
    retry: false,
  });
  const latest = useQuery({
    queryKey: jobsKey,
    queryFn: () => latestHelpJob(component),
    refetchInterval: (q) =>
      q.state.data?.data?.status === "running" ? 750 : 15000,
    retry: false,
  });
  const job = latest.data?.data;
  const running = job?.status === "running";

  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: ["help-sources", activeNodeId] }),
      ...["llama-args", "engine-args-reference", "argument-doc"].map((name) =>
        client.invalidateQueries({ queryKey: [name] }),
      ),
    ]);
  }

  useEffect(() => {
    if (job && job.status !== "running") void refresh();
  }, [job?.id, job?.status]);

  const mutation = useMutation({
    mutationFn: async (change: Change): Promise<HelpJob | null> => {
      switch (change.kind) {
        case "settings":
          await saveHelpSource(change.source, change.settings);
          return null;
        case "selection":
          await changeHelpSelection(change.change);
          return null;
        case "remove":
          await removeHelpCopy(component, change.id);
          return null;
        case "job":
          return (await startHelpJob(change.operation)).data;
        case "cancel":
          return (await cancelHelpJob(change.id)).data;
      }
    },
    onSuccess: async (result) => {
      setPreview(null);
      setEditing(null);
      if (result) {
        client.setQueryData(jobsKey, { data: result });
        await client.invalidateQueries({ queryKey: jobsKey });
      } else await refresh();
    },
    onError: (error) => {
      notifyError("Component change failed")(error);
      if (error instanceof ApiError && error.status === 412) setEditing(null);
      setPreview(null);
      void refresh();
      void latest.refetch();
    },
  });
  return {
    source,
    activeNodeId,
    job,
    running,
    busy: running || mutation.isPending,
    saving: mutation.isPending,
    preview,
    setPreview,
    editing,
    setEditing,
    change: mutation.mutate,
    installations: installations.data?.data ?? [],
    copies: copies.data?.data ?? [],
    loading: settings.enabled && (copies.isLoading || installations.isLoading),
    error:
      latest.error ??
      (settings.enabled ? (installations.error ?? copies.error) : null),
    refresh: () => {
      void refresh();
      void latest.refetch();
    },
    refreshing: installations.isFetching || copies.isFetching,
  };
}

export type HelpController = ReturnType<typeof useHelpComponent>;
