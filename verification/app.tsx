import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, ArrowRight, Check, Copy, LockKeyhole, LogOut } from 'lucide-react';
import './verify.css';

const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const groupLength = 5;
const codeLength = groupLength * 2;
const requestCode = {
  generate() {
    return Array.from(
      crypto.getRandomValues(new Uint8Array(codeLength)),
      (n) => alphabet[n % alphabet.length],
    ).join('');
  },
  format(requestId: string) {
    return `${requestId.slice(0, groupLength)}-${requestId.slice(groupLength)}`;
  },
  parse(input: string) {
    const id = input.toUpperCase().replace(/[\s-]/g, '');
    if (id.length === codeLength && [...id].every((c) => alphabet.includes(c))) return id;
  },
};

const progressTitles = {
  start: 'Check device access',
  created: 'Take this code with you',
  find: 'Find your request',
  found: 'Request found',
};
const titles = {
  ...progressTitles,
  expired: 'Sign-in required',
  denied: 'Access denied',
};
type Step = keyof typeof titles;
type Receipt = { requestCode: string; submissionId: number };

function requestOptions(): RequestInit {
  return { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(15000) };
}

function Verification() {
  const [step, setStep] = useState<Step>('start');
  const [created, setCreated] = useState<Receipt>();
  const [found, setFound] = useState<Receipt>();
  const [input, setInput] = useState('');
  const [retryRequestId, setRetryRequestId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const receipt = step === 'created' ? created : step === 'found' ? found : undefined;

  useEffect(() => {
    if (step !== 'find') heading.current?.focus();
  }, [step]);

  function move(next: Step) {
    setError('');
    setCopied(false);
    setInput('');
    setStep(next);
    if (next === 'start' || !(next in progressTitles)) {
      setCreated(undefined);
      setFound(undefined);
    }
  }

  async function readReceipt(requestId: string, response: Response): Promise<Receipt | undefined> {
    if (response.type === 'opaqueredirect' || response.status === 401) {
      move('expired');
      return;
    }
    if (response.status === 403) {
      move('denied');
      return;
    }
    if (!response.ok) throw new Error();
    const record = await response.json();
    if (record?.requestId !== requestId || !Number.isSafeInteger(record.id)) throw new Error();
    if (record.status === 'queued' || record.status === 'placed') {
      setError('This request is still processing. Check again in a moment.');
      return;
    }
    if (record.status === 'unanswered') {
      if (requestId === retryRequestId) setRetryRequestId('');
      setError('This request ended without an answer. Create a new request on the first device.');
      return;
    }
    if (record.status !== 'done') throw new Error();
    return {
      requestCode: requestCode.format(requestId),
      submissionId: record.id,
    };
  }

  async function lookup(requestId: string): Promise<Receipt | 'missing' | undefined> {
    const response = await fetch(`/api/requests/${requestId}`, requestOptions());
    if (response.status === 404) return 'missing';
    return readReceipt(requestId, response);
  }

  async function runRequest(operation: () => Promise<void>, failureMessage: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await operation();
    } catch {
      setError(failureMessage);
    } finally {
      setPending(false);
    }
  }

  function createRequest() {
    return runRequest(async () => {
      const requestId = retryRequestId || requestCode.generate();
      setRetryRequestId(requestId);
      let result = retryRequestId ? await lookup(requestId) : undefined;
      if (!retryRequestId || result === 'missing') {
        const response = await fetch('/api/requests', {
          ...requestOptions(),
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId }),
        });
        result = await readReceipt(requestId, response);
      }
      if (result) {
        setCreated(result);
        setRetryRequestId('');
        move('created');
      }
    }, 'Could not confirm creation. Retry to check the same request.');
  }

  function findRequest() {
    const requestId = requestCode.parse(input);
    if (!requestId) {
      setError(`Enter the ${codeLength}-character code from your other device.`);
      return;
    }
    return runRequest(async () => {
      const result = await lookup(requestId);
      if (result === 'missing') {
        setError('No request found. Check the code and try again.');
      } else if (result) {
        setFound(result);
        move('found');
      }
    }, 'Could not retrieve the request. Try again.');
  }

  return (
    <>
      <header>
        <strong>
          <span>π</span> Pi Agent
        </strong>
        {step in progressTitles && (
          <>
            <span className="session">Signed in</span>
            <a href="/cdn-cgi/access/logout">
              <LogOut />
              Sign out
            </a>
          </>
        )}
      </header>
      <main>
        <svg className="devices" viewBox="0 0 320 142" fill="none" aria-hidden="true">
          <defs>
            <radialGradient id="halo">
              <stop stopColor="currentColor" stopOpacity=".22" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </radialGradient>
          </defs>
          <circle cx="160" cy="71" r="70" fill="url(#halo)" />
          <g stroke="#63745c" strokeDasharray="2 5">
            <path d="M76 71h168" />
            <circle cx="160" cy="71" r="50" />
          </g>
          <circle cx="160" cy="71" r="31" fill="currentColor" />
          <path
            d="M160 54l14 6v10q0 11-14 18-14-7-14-18V60Z M153 70l5 5 9-10"
            stroke="#192318"
            strokeWidth="2.7"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <g stroke="#e2e7e0" strokeWidth="2.4">
            <rect x="18" y="47" width="57" height="40" rx="5" />
            <path d="M12 91H81L76 96H17Z" />
            <rect x="248" y="39" width="35" height="64" rx="6" />
            <path d="M261 97h9" />
          </g>
        </svg>
        <h1 tabIndex={-1} ref={heading}>
          {titles[step]}
        </h1>
        {receipt && (
          <div className="receipt">
            <output>{receipt.requestCode}</output>
            <div>Submission #{receipt.submissionId} · Completed</div>
          </div>
        )}
        {step === 'start' && (
          <>
            <p>Create a test request here. Then enter its code on your other device.</p>
            <button className="primary" disabled={pending} onClick={createRequest}>
              {pending ? 'Working…' : retryRequestId ? 'Retry request' : 'Create request'} <ArrowRight />
            </button>
            <button disabled={pending} onClick={() => move('find')}>
              I have a code
            </button>
          </>
        )}
        {step === 'created' && created && (
          <>
            <p>On your other device, choose “I have a code” and enter the code above.</p>
            <button
              className="primary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created.requestCode);
                  setError('');
                  setCopied(true);
                } catch {
                  setError('Select the code and copy it manually.');
                }
              }}
            >
              {copied ? (
                <>
                  <Check />
                  Copied
                </>
              ) : (
                <>
                  <Copy />
                  Copy code
                </>
              )}
            </button>
            <button onClick={() => move('find')}>
              Find a request on this device <ArrowRight />
            </button>
          </>
        )}
        {step === 'find' && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              findRequest();
            }}
          >
            <p>
              <label htmlFor="code">Enter the code shown on the first device.</label>
            </p>
            <input
              id="code"
              autoFocus
              placeholder="Request code"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={32}
              readOnly={pending}
              value={input}
              aria-invalid={!!error}
              aria-describedby={error ? 'error' : undefined}
              onChange={(e) => {
                setInput(e.target.value);
                setError('');
              }}
            />
            <button className="primary" disabled={pending || !input.trim()}>
              {pending ? 'Finding…' : 'Find request'} <ArrowRight />
            </button>
          </form>
        )}
        {step === 'found' && (
          <>
            <p>Compare the submission number with the one on your first device.</p>
            <button className="primary" onClick={() => move('start')}>
              Done
            </button>
          </>
        )}
        {step === 'denied' && (
          <p>
            Open the app at its approved address. If access is still blocked, check the access policy and
            proxy settings.
          </p>
        )}
        {step === 'expired' && (
          <>
            <p>Reload to verify your access before continuing.</p>
            <a className="primary" href="/">
              Reload <ArrowRight />
            </a>
          </>
        )}
        {error && (
          <div role="alert" id="error">
            {error}
          </div>
        )}
        {(step === 'find' || step === 'created') && (
          <button
            className="back"
            disabled={pending}
            onClick={() => move(step === 'find' && created ? 'created' : 'start')}
          >
            <ArrowLeft />
            Back
          </button>
        )}
        {step in progressTitles && (
          <div className="progress" aria-hidden="true">
            {Object.keys(progressTitles).map((s) => (
              <span key={s} className={step === s ? 'active' : ''} />
            ))}
          </div>
        )}
        <footer>
          <LockKeyhole />
          Synthetic request · No personal data
        </footer>
      </main>
    </>
  );
}

window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
createRoot(document.getElementById('root')!).render(<Verification />);
