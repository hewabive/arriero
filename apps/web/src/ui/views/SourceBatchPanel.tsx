import type { SourceBatch, SourceBatchItem } from "@arriero/core";
import {
  Alert,
  Badge,
  Button,
  Code,
  Group,
  Paper,
  Progress,
  Stack,
  Text,
} from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import {
  cancelSourceBatch,
  latestSourceBatch,
  startSourceBatch,
} from "../../api/client";
import { useActiveNode } from "../NodeContext";
import { formatLocalDateTime } from "../utils/time";
import { countLabel } from "../utils/plural";
import { notifyError } from "../utils/notify";

export function useSourceBatch() {
  const client = useQueryClient();
  const { activeNodeId } = useActiveNode();
  const key = ["source-batch", activeNodeId];
  const query = useQuery({
    queryKey: key,
    queryFn: latestSourceBatch,
    retry: false,
    refetchInterval: (q) =>
      q.state.data?.data?.status === "running" ? 650 : 10000,
  });
  const start = useMutation({
    mutationFn: startSourceBatch,
    onSuccess: (response) => client.setQueryData(key, response),
    onError: notifyError("Could not start source operation"),
  });
  const cancel = useMutation({
    mutationFn: cancelSourceBatch,
    onSuccess: (response) => client.setQueryData(key, response),
    onError: notifyError("Could not cancel source operation"),
  });
  const job = query.data?.data;
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!job?.finishedAt || last.current === job.id) return;
    last.current = job.id;
    for (const name of [
      "source-publishers",
      "source-repositories",
      "source-repository-drift",
      "source-repository-status",
      "source-repository-operation",
      "llama-source-refs",
      "build-settings",
    ])
      void client.invalidateQueries({ queryKey: [name] });
    if (job.action === "sync")
      void client.resetQueries({ queryKey: ["source-release"] });
  }, [client, job]);
  return {
    job,
    error: query.error,
    start: start.mutate,
    cancel: cancel.mutate,
    busy: query.isPending || job?.status === "running" || start.isPending,
  };
}
export type SourceBatchController = ReturnType<typeof useSourceBatch>;
function remoteMessage(r: NonNullable<SourceBatchItem["remote"]>) {
  const parts = [
    r.ref.replace(/^refs\/(heads|tags)\//, "") + " " + r.commit.slice(0, 10),
    r.relation === "same" ? "same commit" : r.relation,
  ];
  if (r.newTags) parts.push(countLabel(r.newTags, "new tag"));
  if (r.localTags) parts.push(countLabel(r.localTags, "local-only tag"));
  if (r.differentTags)
    parts.push(countLabel(r.differentTags, "conflicting tag"));
  return parts.join(" · ");
}
const names: Record<SourceBatch["action"], string> = {
  sync: "Sync",
  check: "Origin check",
  clone: "Clone",
  register: "Registration",
  forget: "Remove registration",
};
export function SourceBatchPanel({ ctl }: { ctl: SourceBatchController }) {
  const { job } = ctl;
  if (ctl.error) return <Alert color="red">{ctl.error.message}</Alert>;
  if (!job) return null;
  const running = job.status === "running";
  const completed = job.items.filter(
    (i) => !["running", "queued"].includes(i.status),
  ).length;
  const issues = job.items.some(
    (i) =>
      i.status === "failed" ||
      i.remote?.differentTags ||
      i.remote?.relation === "diverged",
  );
  return (
    <Paper withBorder p="sm">
      <Stack gap="xs">
        <Group justify="space-between">
          <Group gap="xs">
            <Text size="sm" fw={600}>
              {names[job.action]}
            </Text>
            <Badge color={issues ? "red" : running ? "blue" : "gray"}>
              {job.status}
            </Badge>
            <Text size="xs" c="dimmed">
              {completed}/{job.items.length} ·{" "}
              {formatLocalDateTime(job.finishedAt ?? job.startedAt)}
            </Text>
          </Group>
          {running && (
            <Button
              size="compact-xs"
              color="red"
              variant="light"
              disabled={job.cancelRequested}
              onClick={() => ctl.cancel(job.id)}
            >
              Cancel
            </Button>
          )}
        </Group>
        {running && <Progress value={(100 * completed) / job.items.length} />}
        {job.items.map((i) => (
          <Group key={i.directory ?? i.sourceId} gap="xs" align="flex-start">
            <Badge
              size="xs"
              variant="dot"
              color={
                i.status === "failed" || i.remote?.differentTags
                  ? "red"
                  : i.status === "succeeded"
                    ? "teal"
                    : i.status === "running"
                      ? "blue"
                      : "gray"
              }
            >
              {i.status}
            </Badge>
            <Code style={{ overflowWrap: "anywhere" }}>
              {i.directory ?? i.sourceId}
            </Code>
            <Text
              size="xs"
              style={{ flex: "1 1 16rem", overflowWrap: "anywhere" }}
            >
              {i.remote ? remoteMessage(i.remote) : i.message}
            </Text>
          </Group>
        ))}
      </Stack>
    </Paper>
  );
}
