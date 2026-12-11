/** Render only identifier-safe fixture names; SQL values remain driver-bound parameters. */
export function sessionFixtureSql(statement: string, table: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(table)) throw new Error("Invalid SQL fixture table identifier");
	return statement.replaceAll("{table}", table).replaceAll("{entries}", `${table}_entries`);
}
