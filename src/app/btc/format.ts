export const usd = (v: number) => v.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
export const utc = (ms: number) => new Date(ms).toISOString().slice(11, 16)

export const priceUsd = (v: number, precision: number) => v.toLocaleString('en-US', { style:'currency', currency:'USD', minimumFractionDigits:precision, maximumFractionDigits:precision })

export function priceEmphasis(value: number, precision: number) {
  const formatted = priceUsd(value, precision)
  const decimal = formatted.indexOf('.')
  if (decimal < 0) return { primary: formatted, secondary: '' }
  let split = decimal
  if (value > 0 && value < 1) {
    const fraction = formatted.slice(decimal + 1)
    const first = fraction.search(/[1-9]/)
    split = decimal + 1 + Math.min(fraction.length, first < 0 ? 2 : first + 2)
  }
  return { primary: formatted.slice(0, split), secondary: formatted.slice(split) }
}
