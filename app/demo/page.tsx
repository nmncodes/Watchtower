import type { Metadata } from 'next';
import { DemoRoom } from './demo-room';

export const metadata: Metadata = {
  title: 'Watchtower demo: replay an outage',
  description: 'Scrub through a week of a simulated ticket shop and watch Watchtower work out what broke. No account needed.',
};

export default function DemoPage() {
  return <DemoRoom />;
}
