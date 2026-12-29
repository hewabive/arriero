import type {
  SourceReleaseCheck,
  SourcePublisherStatus,
  SourceRepositoryStatus,
  SourceSyncReport,
  SourceSyncSection,
} from "@arriero/core";
import { LLAMA_CPP_SOURCE_ID } from "@arriero/core";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Code,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  TextInput,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  DownloadCloud,
  Pencil,
  RefreshCw,
  Save,
  XCircle,
} from "lucide-react";

import { useState } from "react";

import {
  cloneSourceRepository,
  listSourcePublishers,
  getSourceRepositoryDrift,
  checkSourceRelease,
  listSourceRepositories,
  pullSourceRepository,
  updateSourceRepositorySettings,
} from "../../api/client";

import { formatLocalDateTime } from "../utils/time";
import { countLabel } from "../utils/plural";
import {
  SourceBatchPanel,
  useSourceBatch,
  type SourceBatchController,
} from "./SourceBatchPanel";
import { SourcePublishers } from "./SourcePublishers";
import { SourceOperationPanel } from "./SourceOperationPanel";
import {
  invalidateSourceQueries,
  useSourceRepositoryOperation,
} from "./use-source-repository-operation";
import { notifyError } from "../utils/notify";

function checkStatusColor(status: SourceSyncSection["status"]) {
  if (status === "in-sync") return "green";
  if (status === "drift") return "yellow";
  return "red";
}

function checkStatusLabel(status: SourceSyncSection["status"]) {
  if (status === "in-sync") return "in sync";
  if (status === "drift") return "drift";
  return "error";
}

function repositoryStateColor(state: SourceRepositoryStatus["state"]) {
  if (state === "ready") return "green";
  if (state === "dirty") return "yellow";
  if (state === "busy") return "blue";
  if (state === "missing") return "gray";
  return "red";
}

function repositoryStateLabel(status: SourceRepositoryStatus) {
  if (status.state === "busy") {
    return status.activeOperation ?? "busy";
  }
  if (status.state === "missing") return "not cloned";
  return status.state;
}

function SectionCard(props: { section: SourceSyncSection }) {
  const { section } = props;

  if (section.status === "in-sync") {
    return (
      <Paper withBorder p="sm" radius="sm">
        <Group justify="space-between" wrap="nowrap" gap="sm">
          <Stack gap={2} style={{ minWidth: 0 }}>
            <Text fw={600} size="sm">
              {section.title}
            </Text>
            <Text c="dimmed" size="xs">
              {section.summary}
            </Text>
          </Stack>
          <Badge color="green" variant="light">
            in sync
          </Badge>
        </Group>
      </Paper>
    );
  }

  return (
    <Paper withBorder p="md" radius="sm">
      <Group justify="space-between" align="flex-start" wrap="nowrap" mb="xs">
        <Stack gap={2}>
          <Text fw={600}>{section.title}</Text>
          <Text c="dimmed" size="sm">
            {section.description}
          </Text>
        </Stack>
        <Badge color={checkStatusColor(section.status)} variant="light">
          {checkStatusLabel(section.status)}
        </Badge>
      </Group>

      <Text c="dimmed" size="xs" mb="sm">
        Source:{" "}
        <Code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
          {section.sourcePath}
        </Code>
      </Text>

      {section.status === "error" ? (
        <Alert
          color="red"
          variant="light"
          icon={<XCircle size={16} />}
          title={section.summary}
        >
          {section.error}
        </Alert>
      ) : section.divergences.length === 0 ? (
        <Alert
          color="yellow"
          variant="light"
          icon={<AlertTriangle size={16} />}
        >
          {section.summary}
        </Alert>
      ) : (
        <Stack gap="xs">
          <Text size="sm">{section.summary}</Text>
          {section.divergences.map((divergence, index) => (
            <Paper
              key={`${divergence.kind}-${index}`}
              withBorder
              p="xs"
              radius="sm"
            >
              <Group justify="space-between" wrap="nowrap" gap="sm">
                <Code>{divergence.label}</Code>
                <Badge
                  size="sm"
                  variant="light"
                  color={divergence.kind === "unprobed" ? "blue" : "orange"}
                >
                  {divergence.kind}
                </Badge>
              </Group>
              {divergence.detail && (
                <Text c="dimmed" size="xs" mt={4}>
                  {divergence.detail}
                </Text>
              )}
            </Paper>
          ))}
        </Stack>
      )}
    </Paper>
  );
}

function DriftReport({ report }: { report: SourceSyncReport }) {
  const driftCheckCount = report.sections.filter(
    (section) => section.status === "drift",
  ).length;
  const errorCount = report.sections.filter(
    (section) => section.status === "error",
  ).length;
  const checkedAt = `Checked ${formatLocalDateTime(report.checkedAt)}${
    report.commit ? ` at ${report.commit.slice(0, 12)}` : ""
  }`;

  return (
    <Stack gap="xs">
      {report.status === "in-sync" ? (
        <Group gap="xs" wrap="wrap">
          <CheckCircle2 size={16} color="var(--mantine-color-green-6)" />
          <Text size="sm">Integration checks are in sync</Text>
          <Text c="dimmed" size="xs">
            {checkedAt}
          </Text>
        </Group>
      ) : (
        <Alert
          color={report.status === "drift" ? "yellow" : "red"}
          variant="light"
          icon={
            report.status === "drift" ? (
              <AlertTriangle size={16} />
            ) : (
              <XCircle size={16} />
            )
          }
          title={
            report.status === "drift"
              ? `${countLabel(driftCheckCount, "integration check")} report drift`
              : report.status === "unavailable"
                ? "Source is unavailable"
                : `${countLabel(errorCount, "source check")} failed`
          }
        >
          {checkedAt}
        </Alert>
      )}
      {report.sections.map((section) => (
        <SectionCard section={section} key={section.id} />
      ))}
    </Stack>
  );
}

function OriginRow({
  repository,
  busy,
  saving,
  onSave,
}: {
  repository: SourceRepositoryStatus;
  busy: boolean;
  saving: boolean;
  onSave: (originUrl: string, onSaved: () => void) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cleanDraft = draft.trim();
  const canSave =
    cleanDraft.length > 0 &&
    cleanDraft !== repository.spec.originUrl &&
    !busy &&
    !saving;
  const canEdit = !busy && (repository.state === "missing" || repository.valid);

  if (!editing) {
    return (
      <Group gap={6} wrap="wrap">
        <Text c="dimmed" size="sm">
          Origin
        </Text>
        <Code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
          {repository.spec.originUrl}
        </Code>
        <Tooltip label="Change origin">
          <ActionIcon
            size="sm"
            variant="subtle"
            color="gray"
            aria-label="Change origin"
            disabled={!canEdit}
            onClick={() => {
              setDraft(repository.spec.originUrl);
              setEditing(true);
            }}
          >
            <Pencil size={14} />
          </ActionIcon>
        </Tooltip>
      </Group>
    );
  }

  return (
    <Group align="flex-end" gap="xs" wrap="wrap">
      <TextInput
        label="Origin"
        description={
          repository.exists
            ? "Saving changes the checkout's origin remote."
            : "The repository will be cloned from this URL."
        }
        value={draft}
        disabled={busy && !saving}
        autoFocus
        style={{ flex: "1 1 24rem", minWidth: 0 }}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      <Group gap="xs" wrap="nowrap">
        <Button
          size="xs"
          variant="light"
          leftSection={<Save size={14} />}
          loading={saving}
          disabled={!canSave}
          onClick={() => onSave(cleanDraft, () => setEditing(false))}
        >
          Save origin
        </Button>
        <Button
          size="xs"
          variant="subtle"
          color="gray"
          disabled={saving}
          onClick={() => setEditing(false)}
        >
          Cancel
        </Button>
      </Group>
    </Group>
  );
}

const releaseLabels = {
  newer: ["blue", "New release available"],
  current: ["teal", "Latest release checked out"],
  "local-ahead": ["yellow", "Local version is newer"],
  conflict: ["red", "Release tag points to a different commit"],
  unversioned: ["gray", "No local stable tag"],
  "no-release": ["gray", "No stable tags at origin"],
} as const satisfies Record<
  SourceReleaseCheck["status"],
  readonly [string, string]
>;

function StableRelease({ repository }: { repository: SourceRepositoryStatus }) {
  const { spec, currentCommit, latestTag } = repository;
  const check = useQuery({
    queryKey: [
      "source-release",
      spec.id,
      spec.originUrl,
      currentCommit,
      latestTag,
    ],
    queryFn: () => checkSourceRelease(spec.id),
    enabled: false,
    retry: false,
    gcTime: 0,
  });
  const result = check.data?.data;
  const stale =
    result &&
    (result.originUrl !== spec.originUrl ||
      result.localCommit !== currentCommit ||
      result.localTag !== latestTag);

  return (
    <Group gap="sm">
      <Button
        size="xs"
        variant="light"
        leftSection={<RefreshCw size={14} />}
        aria-label={`Check ${repository.displayName} releases`}
        loading={check.isFetching}
        onClick={() => void check.refetch()}
      >
        Check releases
      </Button>
      {check.isError ? (
        <Text size="sm" c="red" style={{ overflowWrap: "anywhere" }}>
          {check.error.message}
        </Text>
      ) : stale ? (
        <Text size="sm" c="dimmed">
          Source changed. Refresh to check again.
        </Text>
      ) : (
        result &&
        !check.isFetching && (
          <>
            {result.latestTag && (
              <Text size="sm">
                Latest stable release <Code>{result.latestTag}</Code>
              </Text>
            )}
            <Text size="sm" fw={500} c={releaseLabels[result.status][0]}>
              {releaseLabels[result.status][1]}
            </Text>
            <Text size="xs" c="dimmed">
              {formatLocalDateTime(result.checkedAt)}
            </Text>
          </>
        )
      )}
    </Group>
  );
}

function SourceRepositoryPanel({
  repository,
  publishers,
  ctl,
}: {
  publishers: SourcePublisherStatus[];
  ctl: SourceBatchController;
  repository: SourceRepositoryStatus;
}) {
  const queryClient = useQueryClient();
  const sourceOperation = useSourceRepositoryOperation(repository.spec.id);

  const driftQuery = useQuery({
    queryKey: ["source-repository-drift", repository.spec.id],
    queryFn: () => getSourceRepositoryDrift(repository.spec.id),
    enabled:
      repository.valid &&
      repository.state !== "busy" &&
      repository.driftSupported,
    refetchInterval: 30_000,
  });

  const cloneMutation = useMutation({
    mutationFn: () =>
      cloneSourceRepository(repository.spec.id, { branch: null }),
    onSuccess: (response) => {
      sourceOperation.setJob(response.data);
      notifications.show({
        title: `${repository.displayName} clone started`,
        message: repository.repoPath,
      });
    },
    onError: notifyError("Clone failed"),
  });

  const settingsMutation = useMutation({
    mutationFn: (originUrl: string) =>
      updateSourceRepositorySettings(repository.spec.id, { originUrl }),
    onSuccess: async (response) => {
      await invalidateSourceQueries(queryClient, repository.spec.id);
      notifications.show({
        title: "Origin updated",
        message: response.data.status.spec.originUrl,
      });
    },
    onError: notifyError("Origin update failed"),
  });

  const pullMutation = useMutation({
    mutationFn: () => pullSourceRepository(repository.spec.id),
    onSuccess: (response) => {
      sourceOperation.setJob(response.data);
      notifications.show({
        title: `${repository.displayName} pull started`,
        message: "Progress is shown below.",
      });
    },
    onError: notifyError("Pull failed"),
  });

  const busy =
    ctl.busy ||
    repository.state === "busy" ||
    sourceOperation.running ||
    cloneMutation.isPending ||
    settingsMutation.isPending ||
    pullMutation.isPending;

  return (
    <Paper withBorder p="md" radius="sm">
      <Stack gap="sm">
        <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
          <Stack gap={4} style={{ flex: "1 1 20rem", minWidth: 0 }}>
            <Group gap="xs" wrap="wrap">
              <Text fw={700}>{repository.displayName}</Text>
              <Badge
                color={
                  repository.spec.location.type === "managed" ? "blue" : "gray"
                }
                variant="outline"
              >
                {repository.spec.location.type}
              </Badge>
              <Badge
                color={repositoryStateColor(repository.state)}
                variant="light"
              >
                {repositoryStateLabel(repository)}
              </Badge>
              {repository.dirty && (
                <Badge color="yellow" variant="outline">
                  dirty
                </Badge>
              )}
            </Group>
            <Text c="dimmed" size="sm">
              <Code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
                {repository.repoPath}
              </Code>
            </Text>
          </Stack>
          <Group gap="xs">
            {repository.state === "missing" && (
              <Button
                size="xs"
                leftSection={<DownloadCloud size={14} />}
                loading={cloneMutation.isPending}
                disabled={busy}
                onClick={() => cloneMutation.mutate()}
              >
                Clone
              </Button>
            )}
            {repository.valid && (
              <Button
                size="xs"
                variant="default"
                leftSection={<DownloadCloud size={14} />}
                loading={pullMutation.isPending}
                disabled={
                  busy || !!repository.dirty || !repository.originMatches
                }
                onClick={() => pullMutation.mutate()}
              >
                Sync
              </Button>
            )}
          </Group>
        </Group>

        {repository.valid && (
          <Group gap="xs" wrap="wrap">
            {repository.tracking === "stable-tag" && (
              <Badge color="teal" variant="light">
                Stable releases
              </Badge>
            )}
            {!repository.branch && repository.tracking === "branch" && (
              <Badge color="gray">Detached · fetch only</Badge>
            )}
            {repository.branch && (
              <Badge color="blue" variant="light">
                {repository.branch}
              </Badge>
            )}
            {repository.currentCommit && (
              <Code>{repository.currentCommit.slice(0, 12)}</Code>
            )}
            {repository.latestTag && (
              <Badge color="grape" variant="light">
                {repository.tracking === "stable-tag" && "Local "}
                {repository.latestTag}
              </Badge>
            )}
          </Group>
        )}

        {repository.tracking === "stable-tag" &&
          !busy &&
          repository.originMatches !== false &&
          (repository.valid || repository.state === "missing") && (
            <StableRelease repository={repository} />
          )}

        <OriginRow
          repository={repository}
          busy={busy}
          saving={settingsMutation.isPending}
          onSave={(originUrl, onSaved) =>
            settingsMutation.mutate(originUrl, { onSuccess: onSaved })
          }
        />

        {repository.remoteUrl && repository.originMatches === false && (
          <Alert
            color="yellow"
            variant="light"
            icon={<AlertTriangle size={16} />}
          >
            Configured origin is{" "}
            <Code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
              {repository.spec.originUrl}
            </Code>
            , but the checkout currently uses{" "}
            <Code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
              {repository.remoteUrl}
            </Code>
            .
          </Alert>
        )}

        {repository.error && (
          <Alert
            color="red"
            variant="light"
            icon={<XCircle size={16} />}
            title={
              repository.state === "missing"
                ? `${repository.displayName} is not cloned`
                : "Source repository is unavailable"
            }
          >
            {repository.error}
          </Alert>
        )}

        {repository.state === "missing" && !repository.error && (
          <Alert
            color="blue"
            variant="light"
            icon={<DownloadCloud size={16} />}
            title={`${repository.displayName} is not cloned`}
          >
            Clone it to{" "}
            {repository.spec.location.type === "managed"
              ? "the managed source directory"
              : "the configured external path"}{" "}
            {repository.driftSupported
              ? "before running integration drift checks."
              : "to work with the engine sources."}
          </Alert>
        )}

        <SourceOperationPanel
          job={sourceOperation.job}
          canceling={sourceOperation.cancelMutation.isPending}
          onCancel={() => sourceOperation.cancelMutation.mutate()}
        />

        <SourcePublishers
          component={
            repository.spec.id === LLAMA_CPP_SOURCE_ID
              ? "llama.cpp"
              : repository.spec.id === "sglang"
                ? "sglang"
                : "vllm"
          }
          rows={publishers}
          ctl={ctl}
        />
        {repository.driftSupported &&
          repository.valid &&
          repository.state !== "busy" && (
            <Box>
              {driftQuery.isLoading && (
                <Group gap="xs">
                  <Loader size="sm" />
                  <Text c="dimmed" size="sm">
                    Checking source drift...
                  </Text>
                </Group>
              )}
              {driftQuery.isError && (
                <Alert color="red" variant="light" icon={<XCircle size={16} />}>
                  {(driftQuery.error as Error).message}
                </Alert>
              )}
              {driftQuery.data?.data && (
                <details>
                  <summary>
                    Arriero integration · {driftQuery.data.data.status}
                  </summary>
                  <Box mt="xs">
                    <DriftReport report={driftQuery.data.data} />
                  </Box>
                </details>
              )}
            </Box>
          )}
      </Stack>
    </Paper>
  );
}

export function SourceSyncView() {
  const queryClient = useQueryClient();
  const repositoriesQuery = useQuery({
    queryKey: ["source-repositories"],
    queryFn: listSourceRepositories,
    refetchInterval: 30_000,
  });

  const repositories = repositoriesQuery.data?.data ?? [];
  const ctl = useSourceBatch();
  const publishers = useQuery({
    queryKey: ["source-publishers"],
    queryFn: listSourcePublishers,
    retry: false,
    refetchInterval: 60000,
  });
  const refresh = async () => {
    await Promise.all([
      repositoriesQuery.refetch(),
      publishers.refetch(),
      queryClient.invalidateQueries({ queryKey: ["source-repository-drift"] }),
      queryClient.resetQueries({ queryKey: ["source-release"] }),
    ]);
  };
  return (
    <Stack gap="md">
      <Group justify="space-between">
        <Text size="sm" c="dimmed" style={{ flex: "1 1 18rem" }}>
          Sync updates existing checkouts on this node. Installed engines and
          active help stay unchanged.
        </Text>
        <Group gap="xs">
          <Tooltip label="Refresh local status">
            <ActionIcon
              aria-label="Refresh local status"
              variant="subtle"
              loading={repositoriesQuery.isFetching || publishers.isFetching}
              onClick={() => void refresh()}
            >
              <RefreshCw size={15} />
            </ActionIcon>
          </Tooltip>
          <Button
            size="xs"
            variant="default"
            disabled={ctl.busy}
            onClick={() => ctl.start({ action: "check" })}
          >
            Check all
          </Button>
          <Button
            size="xs"
            leftSection={<DownloadCloud size={14} />}
            disabled={ctl.busy}
            onClick={() => ctl.start({ action: "sync" })}
          >
            Sync all
          </Button>
        </Group>
      </Group>
      <SourceBatchPanel ctl={ctl} />
      {publishers.error && (
        <Alert color="red">{publishers.error.message}</Alert>
      )}
      {repositoriesQuery.isLoading && (
        <Group gap="xs">
          <Loader size="sm" />
          <Text c="dimmed" size="sm">
            Reading source repositories...
          </Text>
        </Group>
      )}

      {repositoriesQuery.isError && (
        <Alert color="red" variant="light" icon={<XCircle size={16} />}>
          {(repositoriesQuery.error as Error).message}
        </Alert>
      )}

      {repositories.map((repository) => (
        <SourceRepositoryPanel
          key={repository.spec.id}
          repository={repository}
          ctl={ctl}
          publishers={(publishers.data?.data ?? []).filter(
            (p) =>
              (p.series.component === "llama.cpp"
                ? LLAMA_CPP_SOURCE_ID
                : p.series.component) === repository.spec.id,
          )}
        />
      ))}
    </Stack>
  );
}
