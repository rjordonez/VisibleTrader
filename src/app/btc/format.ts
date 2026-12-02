export const usd = (v: number) => v.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
export const utc = (ms: number) => new Date(ms).toISOString().slice(11, 16)
