export const caseRoles = ['owner', 'editor', 'viewer', 'moderator'] as const;
export const nodeKinds = ['BANK', 'WALLET', 'QRIS', 'WEBSITE', 'SOCIAL', 'EVIDENCE', 'EVENT', 'LOCATION', 'PHONE', 'PERSON', 'OTHER'] as const;
export const relationKinds = ['PAYMENT', 'COMMUNICATION', 'REFERENCES', 'SAME_LOCATION', 'OTHER'] as const;
export const nodeSides = ['top', 'bottom', 'right', 'left'] as const;
export type NodeSide = typeof nodeSides[number];
export type CaseRole = typeof caseRoles[number];
export type SourceReference = { kind: 'report' | 'evidence' | 'message'; id: string };
export type Source = SourceReference | { kind: 'note'; text: string };
export type Point = { x: number; y: number };
export type NodeDetail = { text: string } | { latitude: number; longitude: number };
export type CaseNodeInput = {
  kind: typeof nodeKinds[number]; label: string; position: Point; sources: Source[]; detail?: NodeDetail | null;
};
export type CaseEdgeInput = {
  from: string; to: string; fromSide?: NodeSide; toSide?: NodeSide; kind: typeof relationKinds[number]; rationale: string; sources: Source[];
};
export type CaseEventInput = {
  title: string; description: string; date: string | null; precision: 'exact' | 'estimated' | 'unknown'; sources: Source[];
};
type Proposal = { id: string; status: 'proposal' | 'approved' | 'clarification' };
export type NodeAttachment = { id: string; name: string; mime: string; size: number };
export type CaseNode = CaseNodeInput & Proposal & { attachment?: NodeAttachment };
export type CaseEdge = CaseEdgeInput & Proposal;
export type CaseEvent = CaseEventInput & { id: string };
export type CaseContent = { nodes: CaseNode[]; edges: CaseEdge[]; events: CaseEvent[] };
