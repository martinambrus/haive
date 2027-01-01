export function UnknownProviderNotice({ name }: { name: string }) {
  return (
    <p className="text-sm text-neutral-400">
      This version of Haive does not include the provider type <code>{name}</code>, so you can’t
      edit or test it here. Your configuration is still saved.
    </p>
  );
}
