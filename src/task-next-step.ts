/** What an authorized user can do to move a waiting task forward. */
export type TaskNextStep = { kind: 'continue' | 'retry' } | { kind: 'material' | 'answer'; prompt: string }
