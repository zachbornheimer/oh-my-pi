/** Server-database pool bounds: idle connections close after 5 s so many omp processes fit a pooler's budget. */
export const SQL_POOL_OPTIONS: { max: number; idleTimeout: number; connectionTimeout: number } = {
	max: 2,
	idleTimeout: 5,
	connectionTimeout: 15,
};

/** Schemes whose SQL server accepts several connections at once, so the pool is worth bounding. */
const SERVER_SQL_SCHEMES: Record<string, true> = {
	"postgres:": true,
	"postgresql:": true,
	"mysql:": true,
	"mariadb:": true,
};

/** Pool bounds for server databases; an embedded SQLite file has no connection pool to bound. */
export function sqlPoolOptions(url: string): Partial<typeof SQL_POOL_OPTIONS> {
	try {
		const { protocol } = new URL(url);
		return Object.hasOwn(SERVER_SQL_SCHEMES, protocol.toLowerCase()) ? SQL_POOL_OPTIONS : {};
	} catch {
		return {};
	}
}
