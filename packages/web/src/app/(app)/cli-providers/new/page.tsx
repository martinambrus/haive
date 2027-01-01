'use client';

import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api, type CliProviderCatalogEntry, type CliProviderName } from '@/lib/api-client';
import { Card, CardDescription, CardHeader, CardTitle, FormError } from '@/components/ui';
import { CliProviderForm } from '@/components/cli-provider-form';
import { usePageTitle } from '@/lib/use-page-title';

export default function NewCliProviderPage() {
  const router = useRouter();
  const params = useSearchParams();
  const name = params.get('name') as CliProviderName | null;

  const [meta, setMeta] = useState<CliProviderCatalogEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  usePageTitle(meta ? `Add ${meta.displayName}` : 'Add CLI provider');

  useEffect(() => {
    if (!name) {
      router.replace('/cli-providers');
      return;
    }
    api
      .get<{ providers: CliProviderCatalogEntry[] }>('/cli-providers/catalog')
      .then((data) => {
        const found = data.providers.find((p) => p.name === name);
        if (!found) {
          setError(`Unknown provider: ${name}`);
        } else if (!found.createAvailable) {
          setError(`${found.displayName} is not available for this account`);
        } else {
          setMeta(found);
        }
      })
      .catch((err) => setError((err as Error).message ?? 'Failed to load catalog'));
  }, [name, router]);

  if (error) return <FormError message={error} />;
  if (!meta) return <p className="text-sm text-neutral-500">Loading...</p>;

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold text-neutral-50">Add {meta.displayName}</h1>
        <p className="text-sm text-neutral-400">{meta.description}</p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Configuration</CardTitle>
          <CardDescription>
            Default executable:{' '}
            <code className="font-mono text-neutral-300">{meta.defaultExecutable}</code>
          </CardDescription>
        </CardHeader>
        <CliProviderForm mode="create" metadata={meta} />
      </Card>
    </div>
  );
}
