import type { LlamaArgumentDocsSyncReport } from "@arriero/core";
import { Alert, Code, Stack, Text } from "@mantine/core";
import { AlertTriangle } from "lucide-react";

export function SourceSyncPanel(props: {
  report: LlamaArgumentDocsSyncReport | undefined;
  error: Error | null;
}) {
  const report = props.report;
  const helpChanged = report?.helpSource.inSync === false;

  if (props.error) {
    return (
      <Alert color="red" icon={<AlertTriangle size={16} />} variant="light">
        Could not compare the bundled snapshot. {props.error.message}
      </Alert>
    );
  }

  if (!report) {
    return null;
  }

  const sourceUnavailable =
    Boolean(report.source.error) ||
    !report.source.exists ||
    !report.source.isGitRepo;
  const helpUnavailable =
    report.helpSource.inSync === null ||
    Boolean(report.helpSource.current.error) ||
    Boolean(report.helpSource.stored.error);
  const sourceDirty = report.source.dirty === true;
  const phantomRows = report.helpSource.phantomRows ?? [];

  if (
    !sourceUnavailable &&
    !helpUnavailable &&
    !helpChanged &&
    !sourceDirty &&
    phantomRows.length === 0
  ) {
    return null;
  }

  return (
    <details className="argument-secondary-details">
      <summary>
        <Text span size="sm" c="yellow">
          {sourceUnavailable || helpUnavailable
            ? "Source sync unavailable for the bundled llama.cpp snapshot"
            : "Review the bundled llama.cpp snapshot against local sources"}
        </Text>
      </summary>
      <Stack gap="xs" mt="xs">
        {sourceUnavailable && (
          <Alert color="red" icon={<AlertTriangle size={16} />} variant="light">
            The llama.cpp checkout is unavailable. Check the source path and use
            <Code>llama-server --help</Code> to verify the installed binary.
            {report.source.error && (
              <Text mt={4} size="sm">
                {report.source.error}
              </Text>
            )}
          </Alert>
        )}

        {helpUnavailable && (
          <Alert color="red" icon={<AlertTriangle size={16} />} variant="light">
            The local checkout and the bundled snapshot could not be compared.
            {(report.helpSource.current.error ||
              report.helpSource.stored.error) && (
              <Text mt={4} size="sm">
                {report.helpSource.current.error ??
                  report.helpSource.stored.error}
              </Text>
            )}
          </Alert>
        )}

        {helpChanged && !helpUnavailable && (
          <Alert
            color="yellow"
            icon={<AlertTriangle size={16} />}
            variant="light"
          >
            <Text size="sm">
              The bundled snapshot differs from this checkout. Review the
              argument help diff below.
            </Text>
          </Alert>
        )}

        {phantomRows.length > 0 && (
          <Alert
            color="yellow"
            icon={<AlertTriangle size={16} />}
            variant="light"
          >
            <Text size="sm">
              These rows in the generated reference have no matching flag in{" "}
              <Code>common/arg.cpp</Code>.
            </Text>
            <Stack gap={2} mt={4}>
              {phantomRows.map((row) => (
                <Code key={row}>{row}</Code>
              ))}
            </Stack>
          </Alert>
        )}

        {sourceDirty && !sourceUnavailable && (
          <Alert
            color="yellow"
            icon={<AlertTriangle size={16} />}
            variant="light"
          >
            The comparison includes local changes to the llama.cpp checkout.
          </Alert>
        )}
      </Stack>
    </details>
  );
}
