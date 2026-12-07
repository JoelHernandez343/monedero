import { Box, Text, renderToString } from 'ink';

export interface Column<Row> {
  header: string;
  width: number;
  align?: 'left' | 'right';
  value: (row: Row) => string;
  /** Text color for a cell, e.g. red for a difference. */
  color?: (row: Row) => string | undefined;
}

const fit = (text: string, width: number, align: 'left' | 'right') => {
  const clipped = text.length > width ? `${text.slice(0, width - 1)}…` : text;
  return align === 'right' ? clipped.padStart(width) : clipped.padEnd(width);
};

/** A plain text table: fixed-width columns, bold header, optional colors per cell. */
export function Table<Row>({ title, columns, rows, empty = 'No data' }: {
  title?: string;
  columns: Column<Row>[];
  rows: Row[];
  empty?: string;
}) {
  return (
    <Box flexDirection="column" marginTop={1}>
      {title && <Text bold color="cyan">{title}</Text>}
      <Text bold>{columns.map((col) => fit(col.header, col.width, col.align ?? 'left')).join('  ')}</Text>
      <Text dimColor>{columns.map((col) => '─'.repeat(col.width)).join('  ')}</Text>
      {rows.length === 0 && <Text dimColor italic>{empty}</Text>}
      {rows.map((row, i) => (
        <Text key={i}>
          {columns.map((col, c) => (
            <Text key={c} {...(col.color?.(row) ? { color: col.color(row)! } : {})}>
              {fit(col.value(row), col.width, col.align ?? 'left')}
              {c < columns.length - 1 ? '  ' : ''}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}

/** A table as text, for commands that print and exit. */
export const renderTable = <Row,>(props: { title?: string; columns: Column<Row>[]; rows: Row[]; empty?: string }) =>
  renderToString(<Table {...props} />);
