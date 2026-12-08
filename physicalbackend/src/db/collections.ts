// Every physical collection name. All start with "physical_" so they can never
// collide with, or be mistaken for, an online-game collection.
export const COLLECTIONS = {
  settings: 'physical_settings',
  sessions: 'physical_sessions',
  rounds: 'physical_rounds',
  cartelas: 'physical_cartelas',
  sales: 'physical_sales',
  draws: 'physical_draws',
  wins: 'physical_wins',
  audit: 'physical_audit',
} as const;
