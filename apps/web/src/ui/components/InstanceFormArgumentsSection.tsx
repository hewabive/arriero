import {
  ActionIcon,
  Anchor,
  Box,
  Button,
  Group,
  Stack,
  Switch,
  Text,
  Tooltip,
} from "@mantine/core";
import { Plus, RefreshCw } from "lucide-react";

import { useActiveNode } from "../NodeContext";
import { argumentHelpHref } from "../utils/argument-links";
import { ArgumentPicker } from "./ArgumentPicker";
import { ArgumentRow } from "./ArgumentRow";
import {
  type ArgRow,
  RawArgRow,
  canonicalOptionForRow,
  createArgRow,
  replaceCanonicalRow,
  valueTypeFromArgument,
} from "./InstanceArgumentRows";
import { type InstanceFormController } from "./use-instance-form";

export function InstanceFormArgumentsSection({
  fm,
}: {
  fm: InstanceFormController;
}) {
  const { activeNodeId } = useActiveNode();
  const help = fm.argsCatalogQuery.data?.data.engineeringHelp;
  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <Group gap="sm">
          <Text fw={600} size="sm">
            Arguments
          </Text>
          {help?.edition && (
            <Anchor
              size="xs"
              target="_blank"
              rel="noopener noreferrer"
              href={argumentHelpHref(null, help, activeNodeId)}
            >
              Open help · {help.version ?? "snapshot"} · r{help.revision}
            </Anchor>
          )}
        </Group>
        <Group gap="xs">
          <Switch
            size="sm"
            label="Deprecated"
            checked={fm.showDeprecatedArgs}
            onChange={(event) =>
              fm.setShowDeprecatedArgs(event.currentTarget.checked)
            }
          />
          <Switch
            size="sm"
            label="Raw view"
            checked={fm.showRawArgs}
            onChange={(event) => fm.setShowRawArgs(event.currentTarget.checked)}
          />
          <Button
            size="xs"
            variant="light"
            leftSection={<Plus size={14} />}
            onClick={() => fm.setArgRows((rows) => [...rows, createArgRow()])}
          >
            Add raw
          </Button>
        </Group>
      </Group>
      <Group align="flex-end" gap="xs" wrap="nowrap">
        <Box style={{ flex: 1 }}>
          <ArgumentPicker
            isError={fm.argsCatalogQuery.isError}
            isFetching={fm.argsCatalogQuery.isFetching}
            errorPlaceholder="Unable to read --help from this binary"
            data={fm.visibleKnownArgs.map((option) => {
              const names = option.compatibility.binaryNames;
              const nameLabel = [
                option.compatibility.binaryPrimaryName,
                ...names.filter(
                  (name) => name !== option.compatibility.binaryPrimaryName,
                ),
              ]
                .filter(Boolean)
                .join(", ");
              return {
                value: option.primaryName,
                label: `${nameLabel}${option.valueHint ? ` ${option.valueHint}` : ""} · ${option.category}${option.compatibility.presentInBinary ? "" : " · not in binary"}`,
                disabled: !option.compatibility.presentInBinary,
                searchTerms: [option.primaryName, ...option.names],
              };
            })}
            onPick={(value) => {
              const option = fm.knownArgByName.get(value);
              if (option) {
                fm.setArgRows((rows) => replaceCanonicalRow(rows, option));
              }
            }}
          />
        </Box>
        <Tooltip label={fm.argsCatalogTooltip} multiline maw={420} interactive>
          <ActionIcon
            aria-label="Reload arguments from binary help"
            variant="subtle"
            loading={
              fm.argsCatalogQuery.isFetching || fm.refreshArgsMutation.isPending
            }
            onClick={() => fm.refreshArgsMutation.mutate()}
          >
            <RefreshCw size={16} />
          </ActionIcon>
        </Tooltip>
      </Group>
      {fm.argsCatalogQuery.data?.data.source.kind === "fallback" && (
        <Text c="orange" size="xs">
          Could not read this installation’s help. The suggested arguments are
          unverified.
        </Text>
      )}
      {fm.argsCatalogQuery.isError && (
        <Text c="red" size="xs">
          {(fm.argsCatalogQuery.error as Error).message}
        </Text>
      )}
      {fm.defaultOverlay.map((option) => (
        <ArgumentRow
          help={fm.argsCatalogQuery.data?.data.engineeringHelp}
          key={`default:${option.primaryName}`}
          keyLabel={option.primaryName}
          option={option}
          value={fm.defaultRowValue(option)}
          isDefault
          active={fm.defaultRowActive(option)}
          onToggle={(nextActive) => fm.setDefaultActive(option, nextActive)}
          onRemove={() => undefined}
          onValueChange={(value) => fm.setDefaultValue(option, value)}
        />
      ))}
      {fm.manualArgRows.length === 0 && (
        <Text c="dimmed" size="xs">
          No extra arguments. Host, port, model and router preset are configured
          above.
        </Text>
      )}
      {fm.manualArgRows.map((row, index) => {
        const option = canonicalOptionForRow(row, fm.knownArgByName);
        const onChange = (nextRow: ArgRow) =>
          fm.setArgRows((rows) =>
            rows.map((item) => (item.id === row.id ? nextRow : item)),
          );
        const onRemove = () =>
          fm.setArgRows((rows) => rows.filter((item) => item.id !== row.id));

        if (option && !fm.showRawArgs) {
          return (
            <ArgumentRow
              help={fm.argsCatalogQuery.data?.data.engineeringHelp}
              key={row.id}
              keyLabel={option.primaryName}
              option={option}
              value={row.value}
              isDefault={false}
              active
              onToggle={() => undefined}
              onRemove={onRemove}
              onValueChange={(value) =>
                onChange({
                  ...row,
                  key: option.primaryName,
                  value,
                  valueType: valueTypeFromArgument(option),
                })
              }
            />
          );
        }

        return (
          <RawArgRow
            key={row.id}
            row={row}
            index={index}
            canRemove
            onChange={onChange}
            onRemove={onRemove}
          />
        );
      })}
    </Stack>
  );
}
