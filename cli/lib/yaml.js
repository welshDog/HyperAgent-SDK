function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function scalar(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  throw new TypeError(`Unsupported YAML scalar: ${typeof value}`)
}

function dumpNode(value, indent) {
  const pad = '  '.repeat(indent)

  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]\n`
    return value.map((item) => {
      if (isPlainObject(item) && Object.keys(item).length > 0) {
        const [[key, child], ...rest] = Object.entries(item)
        const firstLine = isPlainObject(child) || Array.isArray(child)
          ? `${pad}- ${JSON.stringify(key)}:\n${dumpNode(child, indent + 2)}`
          : `${pad}- ${JSON.stringify(key)}: ${scalar(child)}\n`
        const remaining = rest.map(([restKey, restValue]) => {
          const prefix = `${'  '.repeat(indent + 1)}${JSON.stringify(restKey)}:`
          if (isPlainObject(restValue) || Array.isArray(restValue)) return `${prefix}\n${dumpNode(restValue, indent + 2)}`
          return `${prefix} ${scalar(restValue)}\n`
        }).join('')
        return firstLine + remaining
      }
      if (Array.isArray(item) || isPlainObject(item)) return `${pad}-\n${dumpNode(item, indent + 1)}`
      return `${pad}- ${scalar(item)}\n`
    }).join('')
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) return `${pad}{}\n`
    return entries.map(([key, child]) => {
      const prefix = `${pad}${JSON.stringify(key)}:`
      if (Array.isArray(child) || isPlainObject(child)) {
        if (child.length === 0 || Object.keys(child).length === 0) return `${prefix} ${Array.isArray(child) ? '[]' : '{}'}\n`
        return `${prefix}\n${dumpNode(child, indent + 1)}`
      }
      return `${prefix} ${scalar(child)}\n`
    }).join('')
  }

  return `${pad}${scalar(value)}\n`
}

function dumpYaml(value) {
  return dumpNode(value, 0)
}

module.exports = { dumpYaml }
