import { useState } from 'react';

import { buildPlan, readBuildSource, rememberBuildSource } from '@lib/build';
import { usePublisherStream } from '@/panels/usePublisherStream';
import { platformDot, platformHue } from '@lib/platform-hue';
import { suggestNextBuild, suggestNextVersion } from '@lib/version';
import { PLATFORMS, PLATFORM_NAMES } from '@/types/api';

import { ActionRow, ErrorLine, Log } from '@components/ui';
import { Button, Card, Field, Select, TextInput } from '@/panels/ui';

import { Rung, Tally } from '@/panels/ladder';
import type { GameTabProps } from './types';

export function BuildsTab({ gameId, channel, scope, onPublished }: GameTabProps) {
  const suggestedVersion = suggestNextVersion(scope.version);
  const suggestedBuild = suggestNextBuild(Object.values(scope.latest));
  const [version, setVersion] = useState(suggestedVersion);
  const [buildNumber, setBuildNumber] = useState(String(suggestedBuild ?? 1));
  // DetailPane remounts this form on every game or channel change.
  const [source, setSource] = useState(() => readBuildSource(gameId, channel));
  const [perPlatform, setPerPlatform] = useState(Boolean(source.windows || source.macos));
  const [preview, setPreview] = useState<string | null>(null);
  const [action, setAction] = useState<'preview' | 'publish'>('preview');
  const [published, setPublished] = useState('');
  const stream = usePublisherStream();
  const { request, previewKey, hasFolder } = buildPlan(
    gameId,
    channel,
    version,
    buildNumber,
    source,
    perPlatform,
    scope.latest
  );
  const ready = preview === previewKey;
  const missing = !hasFolder
    ? 'Enter a build folder.'
    : !request.version || !request.executable || !/^\d+$/.test(request.buildNumber)
      ? 'Enter a version, numeric build number and executable.'
      : '';
  const status = published ? 'Published ' + published : ready ? 'Preview passed' : missing;

  async function run(dryRun: boolean) {
    if (stream.busy || missing || (!dryRun && !ready)) return;
    const summary = `${gameId} ${request.version} (#${request.buildNumber})`;
    if (
      !dryRun &&
      !window.confirm(`Publish ${summary} to ${channel}?\nPlayers will see this build immediately.`)
    )
      return;

    setAction(dryRun ? 'preview' : 'publish');
    setPreview(null);
    setPublished('');
    const code = await stream.start('/api/publish', { ...request, dryRun });
    if (code !== 0) return;
    if (dryRun) {
      rememberBuildSource(request);
      setPreview(previewKey);
      return;
    }
    setPublished(summary);
    setVersion(suggestNextVersion(request.version));
    setBuildNumber(String(Math.max(suggestedBuild ?? 1, Number(request.buildNumber) + 1)));
    onPublished();
  }

  const diverged = Object.entries(scope.latest).filter(
    ([, entry]) => scope.version && entry.version !== scope.version
  );

  return (
    <Card>
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-edge pb-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-5 gap-y-1">
          <Rung label="channel" value={channel} dot="bg-accent" tone="text-accent" />
          <Rung
            label="live"
            value={scope.version || 'none'}
            dot="bg-ink-faint"
            tone={scope.version ? 'text-ink' : 'text-ink-subtle'}
          />
          {diverged.map(([platform, entry]) => (
            <Rung
              key={platform}
              label={`${platform} behind`}
              value={`${entry.version} #${entry.build}`}
              dot={platformDot(platform)}
              tone={platformHue(platform)}
            />
          ))}
        </div>
        {suggestedBuild !== null ? <Tally value={suggestedBuild} label="next build" /> : null}
      </header>

      <fieldset
        className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2"
        disabled={stream.busy}
        onChange={() => {
          setPreview(null);
          setPublished('');
        }}
      >
        <Field
          label="Version"
          required
          htmlFor="build-version"
          action={
            suggestedVersion && suggestedVersion !== version ? (
              <button
                type="button"
                onClick={() => setVersion(suggestedVersion)}
                title={`Use the suggested next version, ${suggestedVersion}`}
                className="border-none bg-none p-0 text-[11px] text-ink-subtle underline underline-offset-2 hover:text-ink"
              >
                use {suggestedVersion}
              </button>
            ) : undefined
          }
        >
          <TextInput
            id="build-version"
            className="font-mono"
            value={version}
            placeholder="0.4.1"
            onChange={(event) => setVersion(event.target.value)}
          />
        </Field>

        <Field
          label="Build number"
          required
          htmlFor="build-number"
          action={
            suggestedBuild !== null && String(suggestedBuild) !== buildNumber ? (
              <button
                type="button"
                onClick={() => setBuildNumber(String(suggestedBuild))}
                title={`Use the next build number, ${suggestedBuild}`}
                className="border-none bg-none p-0 text-[11px] text-ink-subtle underline underline-offset-2 hover:text-ink"
              >
                use {suggestedBuild}
              </button>
            ) : undefined
          }
        >
          <TextInput
            id="build-number"
            className="font-mono"
            value={buildNumber}
            placeholder="103"
            onChange={(event) => setBuildNumber(event.target.value)}
          />
        </Field>

        <Field label="Executable" required htmlFor="build-executable">
          <TextInput
            id="build-executable"
            className="font-mono"
            value={source.executable}
            placeholder={`${gameId}.exe`}
            onChange={(event) => setSource({ ...source, executable: event.target.value })}
          />
        </Field>

        <Field label="Build layout" htmlFor="build-layout">
          <Select
            id="build-layout"
            value={perPlatform ? 'platforms' : 'single'}
            onChange={(event) => setPerPlatform(event.target.value === 'platforms')}
          >
            <option value="single">One Windows folder</option>
            <option value="platforms">Separate platform folders</option>
          </Select>
        </Field>
        {perPlatform ? (
          PLATFORMS.map((platform) => (
            <Field
              key={platform}
              label={PLATFORM_NAMES[platform] + ' folder'}
              htmlFor={'build-' + platform}
            >
              <TextInput
                id={'build-' + platform}
                className="font-mono"
                value={source[platform]}
                placeholder="Leave blank to skip"
                onChange={(event) => setSource({ ...source, [platform]: event.target.value })}
              />
            </Field>
          ))
        ) : (
          <div className="sm:col-span-2">
            <Field label="Build folder" htmlFor="build-input" required>
              <TextInput
                id="build-input"
                className="font-mono"
                value={source.inputDir}
                placeholder="C:\Builds\Windows"
                onChange={(event) => setSource({ ...source, inputDir: event.target.value })}
              />
            </Field>
          </div>
        )}
      </fieldset>

      {stream.verdict.state === 'failed' || stream.verdict.state === 'stopped' ? (
        <ErrorLine>Run incomplete. Check the log and refresh before retrying.</ErrorLine>
      ) : null}

      <ActionRow>
        <span role="status" className="mr-auto text-xs text-ink-muted">
          {status}
        </span>
        <Button
          variant={ready ? 'secondary' : 'primary'}
          onClick={() => void run(true)}
          busy={stream.busy && action === 'preview'}
          disabled={Boolean(missing) || stream.busy}
        >
          Preview build
        </Button>
        <Button
          variant={ready ? 'primary' : 'secondary'}
          onClick={() => void run(false)}
          busy={stream.busy && action === 'publish'}
          disabled={!ready || stream.busy}
        >
          Publish to {channel}
        </Button>
      </ActionRow>
      {stream.log ? <Log lines={stream.log} /> : null}
    </Card>
  );
}
