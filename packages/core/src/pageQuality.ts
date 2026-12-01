export interface PageQuality {
  state: 'heuristic' | 'verified' | 'uncertain' | 'unsupported';
  reasons: string[];
}
