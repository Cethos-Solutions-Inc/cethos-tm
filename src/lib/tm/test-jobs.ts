import { getServiceClient } from "@/lib/supabase/server";

/**
 * Applicant tests stay apart from the translation memories. Several
 * candidates get the same source text, so a memory would show one
 * candidate's answers to the next, and unchecked test translations would be
 * offered in client jobs. A test job therefore reads nothing from a memory
 * and writes nothing to one, whatever is attached to it.
 */
export async function isTestJob(jobId: string): Promise<boolean> {
  const supabase = await getServiceClient();
  const { data, error } = await supabase.from("jobs").select("job_class").eq("id", jobId).maybeSingle();
  if (error) throw new Error(`Job lookup failed: ${error.message}`);
  return data?.job_class === "test";
}
