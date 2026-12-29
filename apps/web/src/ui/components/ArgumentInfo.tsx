import type { ArgumentOption, HelpContext } from "@arriero/core";
import { ActionIcon, Badge, Button, Group, Popover, Text } from "@mantine/core";
import { ExternalLink, Info } from "lucide-react";

import { useActiveNode } from "../NodeContext";
import { argumentHelpHref } from "../utils/argument-links";

export function ArgumentInfo(props: {
  option: ArgumentOption;
  help: HelpContext | undefined;
}) {
  const { option, help } = props;
  const { activeNodeId } = useActiveNode();

  return (
    <Popover width={340} position="bottom-end" withArrow shadow="md">
      <Popover.Target>
        <ActionIcon
          aria-label={`${option.primaryName} help`}
          variant="subtle"
          color="gray"
        >
          <Info size={15} />
        </ActionIcon>
      </Popover.Target>
      <Popover.Dropdown>
        <Group gap="xs" mb={4}>
          <Badge variant="light" size="xs">
            {option.category}
          </Badge>
          <Badge variant="outline" size="xs">
            {option.valueType}
          </Badge>
          {!option.compatibility.presentInBinary && (
            <Badge color="red" variant="light" size="xs">
              not in binary
            </Badge>
          )}
        </Group>
        <Text size="sm">
          {option.doc.summary ||
            (help?.series && !/^ru(?:-|$)/i.test(help.series.locale)
              ? option.help
              : option.helpRu || option.help)}
        </Text>
        {option.allowedValues.length > 0 && (
          <Text c="dimmed" size="xs" mt={6}>
            Values: {option.allowedValues.join(", ")}
          </Text>
        )}
        <Text c="dimmed" size="xs" mt={6}>
          {option.names.join(", ")}
        </Text>
        {help?.reason === "observed" && (
          <Text size="xs" c="yellow" mt="xs">
            Local reference · {help.version} · Runtime behavior unverified
          </Text>
        )}
        {help?.reason === "cpu-base" && (
          <Text size="xs" c="yellow" mt="xs">
            vLLM {help.version} · Options and defaults may differ on CPU.
          </Text>
        )}
        {help && !help.edition && (
          <Text size="xs" c="dimmed" mt="xs">
            {help.reason === "disabled"
              ? "Engineering help is disabled."
              : `No verified help for this installation (${help.reason}).`}
          </Text>
        )}
        {help &&
          help.reason !== "disabled" &&
          (option.doc.exists || !help.edition) && (
            <Button
              component="a"
              href={argumentHelpHref(
                option.doc.primaryName ?? option.primaryName,
                help,
                activeNodeId,
              )}
              target="_blank"
              rel="noreferrer"
              variant="light"
              size="xs"
              mt="xs"
              leftSection={<ExternalLink size={14} />}
            >
              {help.edition ? "Engineering help" : "Browse reference"}
            </Button>
          )}
      </Popover.Dropdown>
    </Popover>
  );
}
