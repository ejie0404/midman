import { formatToken } from "../../lib/money";

/** Exact-money display. Never floats: formats smallest-unit bigint strings. */
export default function Money({
  units,
  prefix,
  decimals = 6,
  symbol = "USDC",
}: {
  units: string | bigint;
  prefix?: string;
  decimals?: number;
  symbol?: string;
}) {
  return (
    <span>
      {prefix ? `${prefix} ` : ""}
      {formatToken(units, decimals, symbol)}
    </span>
  );
}
