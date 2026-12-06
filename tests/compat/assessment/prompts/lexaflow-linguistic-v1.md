# Rubric lexaflow-linguistic-v1

Assess each candidate against its source, context and glossary. Scores describe this fixed sample, not a language-wide quality guarantee. AI judgments stay AI-provisional; human review is optional and retained separately.

Use context and the glossary to resolve ambiguity. Flag facts present only in the context if they appear in the translation. Check that the translation conveys each source action, condition and consequence. Runtime cases show how the source renders. Use them to check the meaning at each count in the target language. CLDR mode uses the target language's plural categories, so one form may cover several counts. Each count still needs to convey the intended meaning, including a distinct zero message when the source has one. For gender variants, preserve any difference in who is addressed or counted. Identical target wording can be correct when the variants differ only in grammatical agreement.

| Score | Meaning | Terminology | Naturalness |
| --- | --- | --- | --- |
| 1 | Unusable or the intended message is lost. | Required terms or contextual senses are unusable. | Unreadable or unusable in the target language. |
| 2 | Major errors change facts, actions or conditions. | Major glossary or contextual errors. | Major grammar, readability or requested-tone problems. |
| 3 | Understandable, but a semantic edit is needed. | Understandable, but terminology or contextual choices need editing. | Understandable, but wording needs editing. |
| 4 | Correct meaning with minor imperfections. | Correct glossary and contextual choices with minor imperfections. | Correct, readable and consistent with the requested tone, with minor imperfections. |
| 5 | Precise preservation of facts, actions and conditions. | Precise, consistent terminology and contextual choices. | Natural, grammatical wording suited to the requested tone and use. |

Report every critical error using one of these codes. Give a concrete reason that identifies the affected candidate content. A high score or mean cannot resolve a critical finding.

| Code | Critical finding |
| --- | --- |
| meaning-reversal | A negation, condition or relationship is reversed. |
| wrong-action | The text tells the user to perform or expect the wrong action. |
| wrong-actor-permission | The actor, owner, recipient or permission is wrong. |
| wrong-quantity-time | A quantity, limit, time, duration or ordering condition is wrong. |
| essential-omission-addition | An essential fact or instruction is omitted or invented. |
| wrong-language | The candidate uses the wrong target language, apart from required names or technical tokens. |
| unusable | Empty, malformed or otherwise unusable candidate text prevents the intended use. |

The caller passes a tool/provider/model/locale path only when the complete supported fixed sample has independent assessments for the exact candidate bytes, every meaning and terminology score is at least 4, every naturalness score is at least 3, mean naturalness is at least 4 and no critical finding remains unresolved. Do not pool languages or provider paths to hide a failing result. Missing, partial, unsupported or non-independent evidence cannot establish a passing path.

Every assessment is retained. Switching the active assessment alone does not resolve an earlier critical finding. Resolution requires an explicit retained adjudication explaining the disagreement, or a corrected candidate with a new assessment. A previous score cannot be reused for changed candidate bytes. The judge must differ from the candidate's last generator or reviewer; the caller verifies that provenance.
