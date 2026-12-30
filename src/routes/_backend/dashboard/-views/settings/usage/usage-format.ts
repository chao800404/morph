/** Small charges keep the digits that make them more than zero. */
export function formatCost(cost: number, currency: string): string {
  const small = cost !== 0 && Math.abs(cost) < 0.01;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: small ? 4 : 2,
  }).format(cost);
}

export function formatQuantity(quantity: number): string {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: Math.abs(quantity) < 1 ? 4 : 2,
  }).format(quantity);
}

/** `YYYY-MM-DD` is a UTC day, whatever the reader's time zone. */
export function formatDay(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}
