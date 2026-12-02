import { z } from 'zod';
import { DomainError, parse } from '../../contracts/index.js';
import type { Interaction, Reply } from '../../contracts/control.js';

export function validateReply(interaction: Interaction, value: Reply['value']) {
  const input = interaction.input;
  if (!input) return;
  switch (input.kind) {
    case 'text':
    case 'correction':
      parse(z.string().trim().min(1).max(2000), value);
      break;
    case 'number':
      parse(z.number().min(input.min).max(input.max), value);
      break;
    case 'rating':
      parse(z.number().int().min(1).max(5), value);
      break;
    case 'approval':
      parse(z.boolean(), value);
      break;
    case 'single':
      if (!input.options.some(option => option.id === value)) throw new DomainError('INVALID_INPUT', '请选择一项有效选项');
      break;
    case 'multiple': {
      const ids = parse(z.array(z.string()).min(1).max(input.options.length), value);
      if (new Set(ids).size !== ids.length || ids.some(id => !input.options.some(option => option.id === id))) {
        throw new DomainError('INVALID_INPUT', '所选选项无效或重复');
      }
      break;
    }
  }
}
