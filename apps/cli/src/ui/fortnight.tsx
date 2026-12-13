import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { pendingLines, pendingReport } from '../commands/fortnight.tsx';
import { isRealDate, today } from '../dates.ts';
import { AdjustmentForm, EnvelopeForm, IncomeForm } from './forms.tsx';
import { Form, type Values } from './form.tsx';
import { useApi, useCapture } from './hooks.ts';

// "Start a fortnight": its date and what is pending, then the deposit, gains or
// adjustments, and what to set aside. What is pending is checked once the date is
// confirmed, since checking creates the period's fixed charge occurrences. Saving a step with no amount skips it; the
// envelope step repeats until skipped, to set aside in several envelopes.

type Step = 'date' | 'pending' | 'income' | 'adjustment' | 'envelopes' | 'done';

function Pending({ date }: { date: string }) {
  const report = useApi(() => pendingReport(date), [date]);
  if (report.error) return <Text color="red">{`Error: ${report.error}`}</Text>;
  if (!report.data) return <Text dimColor>Checking what is pending…</Text>;
  const lines = pendingLines(report.data);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text dimColor>{`Pending on ${date} (statements due by ${report.data.until})`}</Text>
      {lines.length === 0 ? <Text color="green">  Nothing pending</Text> : lines.map((line) => <Text key={line} color="yellow">{`  ⚠ ${line}`}</Text>)}
    </Box>
  );
}

export function FortnightWizard({ onDone }: { onDone: (message: string) => void }) {
  const [step, setStep] = useState<Step>('date');
  const [values, setValues] = useState<Values>({ date: today() });
  const [recorded, setRecorded] = useState<string[]>([]);
  // A new key per form, so each envelope pass is its own movement.
  const [pass, setPass] = useState(0);
  const date = values.date ?? today();
  const next = (to: Step) => (message: string) => {
    if (message !== 'Skipped') setRecorded((all) => [...all, message]);
    setPass((n) => n + 1);
    setStep(to === 'envelopes' && step === 'envelopes' && message === 'Skipped' ? 'done' : to);
  };
  useInput((_input, key) => { if (key.return) onDone(`Fortnight of ${date}: ${recorded.length} recorded`); }, { isActive: step === 'done' });
  useInput((_input, key) => { if (key.return) setStep('income'); }, { isActive: step === 'pending' });
  // esc on what is pending goes back to the date instead of leaving.
  useCapture(step === 'pending' ? () => setStep('date') : undefined);

  const header = <Text bold color="cyan">{`START A FORTNIGHT${step === 'date' || step === 'pending' ? '' : ` · ${date}`}`}</Text>;
  const hint = <Text dimColor>Leave the amount empty and save to skip a step.</Text>;
  return (
    <Box flexDirection="column">
      {header}
      {step === 'date' && (
        <Form
          title="When does it start?"
          fields={[{ name: 'date', label: 'Date', kind: 'date' }]}
          values={values}
          onChange={setValues}
          onSubmit={async () => {
            if (!isRealDate(date)) throw new Error('Give a real YYYY-MM-DD date');
            return 'ok';
          }}
          onDone={() => setStep('pending')}
        />
      )}
      {step === 'pending' && (
        <>
          <Pending date={date} />
          <Box marginTop={1}><Text dimColor>enter continue · esc change the date</Text></Box>
        </>
      )}
      {step === 'income' && <>{hint}<IncomeForm key={pass} title="1. WHAT WAS DEPOSITED" initial={{ date }} skipWhenEmpty onDone={next('adjustment')} /></>}
      {step === 'adjustment' && <>{hint}<AdjustmentForm key={pass} title="2. GAINS OR ADJUSTMENTS" initial={{ date }} skipWhenEmpty onDone={next('envelopes')} /></>}
      {step === 'envelopes' && <>{hint}<EnvelopeForm key={pass} title="3. SET ASIDE (repeats until skipped)" initial={{ date }} skipWhenEmpty onDone={next('envelopes')} /></>}
      {step === 'done' && (
        <Box flexDirection="column" marginTop={1}>
          {recorded.length === 0 ? <Text dimColor>Nothing recorded</Text> : recorded.map((line, i) => <Text key={i} color="green">{`✓ ${line}`}</Text>)}
          <Box marginTop={1}><Text dimColor>enter finish</Text></Box>
        </Box>
      )}
    </Box>
  );
}
