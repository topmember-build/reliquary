// Strict JSON Schemas for the swarm. Root is always an object, every property
// required, additionalProperties false. Optional values are nullable.

export const SCOUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['lens', 'summary', 'findings', 'field_hypotheses', 'open_questions'],
  properties: {
    lens: { type: 'string' },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      minItems: 4,
      maxItems: 18,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'start', 'end', 'kind', 'claim', 'evidence', 'confidence'],
        properties: {
          file: { type: ['string', 'null'] },
          start: { type: ['integer', 'null'] },
          end: { type: ['integer', 'null'] },
          kind: { type: 'string' },
          claim: { type: 'string' },
          evidence: { type: 'string' },
          confidence: { type: 'number' }
        }
      }
    },
    field_hypotheses: {
      type: 'array',
      minItems: 4,
      maxItems: 18,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'scope', 'offset', 'size', 'type', 'description', 'evidence', 'confidence'],
        properties: {
          name: { type: 'string' },
          scope: { type: 'string' },
          offset: { type: ['integer', 'null'] },
          size: { type: ['integer', 'null'] },
          type: { type: 'string' },
          description: { type: 'string' },
          evidence: { type: 'string' },
          confidence: { type: 'number' }
        }
      }
    },
    open_questions: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string' } }
  }
};

export const FOREMAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['format_name', 'summary', 'format_notes', 'fields', 'codec_code', 'self_check'],
  properties: {
    format_name: { type: 'string' },
    summary: { type: 'string' },
    format_notes: { type: 'string' },
    fields: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'type', 'description', 'editable'],
        properties: {
          path: { type: 'string' },
          type: { type: 'string' },
          description: { type: 'string' },
          editable: { type: 'boolean' }
        }
      }
    },
    codec_code: { type: 'string' },
    self_check: { type: 'string' }
  }
};

export const REPAIR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['diagnosis', 'changes', 'codec_code'],
  properties: {
    diagnosis: { type: 'string' },
    changes: { type: 'string' },
    codec_code: { type: 'string' }
  }
};
