/** docs/ui.md#字体: a number that stands out, its unit small after it. */
export function BigNumber({ value, unit }: { value: number | string; unit: string }) {
  return (
    <p className="text-3xl font-semibold">
      {value}
      {unit && <span className="ml-1 text-sm font-normal text-muted-foreground">{unit}</span>}
    </p>
  );
}
