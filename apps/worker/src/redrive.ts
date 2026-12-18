import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';

// Moves messages from `<source>-dlq` back to `<source>`, at most `max`. Each message is
// deleted from the dead-letter queue only after the send succeeded, so a crash in between
// duplicates it (at least once) and never loses it; consumers are idempotent (ADR 9).
// Returns the job ids found in the moved bodies, for the operator.
export async function redrive(
  sqs: SQSClient,
  source: string,
  max = Number.POSITIVE_INFINITY,
) {
  const url = async (QueueName: string) =>
    (await sqs.send(new GetQueueUrlCommand({ QueueName }))).QueueUrl;
  const [from, to] = [await url(`${source}-dlq`), await url(source)];
  const jobIds = new Set<string>();
  let moved = 0;
  while (moved < max) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: from,
        MaxNumberOfMessages: Math.min(10, max - moved),
        WaitTimeSeconds: 1,
      }),
    );
    if (!Messages.length) break;
    for (const m of Messages) {
      await sqs.send(
        new SendMessageCommand({ QueueUrl: to, MessageBody: m.Body }),
      );
      await sqs.send(
        new DeleteMessageCommand({
          QueueUrl: from,
          ReceiptHandle: m.ReceiptHandle,
        }),
      );
      moved++;
      try {
        const id = JSON.parse(m.Body ?? '').jobId;
        if (typeof id === 'string') jobIds.add(id);
      } catch {} // a malformed body is moved like any other; it has no job to report
    }
  }
  return { moved, jobIds: [...jobIds] };
}
