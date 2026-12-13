# Issue Runner for T3 Code

Issue Runner coordinates the delivery of GitHub Issues through native T3 Code conversations.

## Language

**Worker**:
An Agent responsible for executing Assignments from Core.

**Agent Session**:
Core's live interaction with one Worker conversation in a stage work directory. It has a one-to-one binding to a Worker Thread while open.

**Worker Thread**:
The native T3 conversation that holds a Worker's history and can outlive an Agent Session.

**Run**:
One live Core CLI invocation.

**Delivery Task**:
Work selected for delivery within one Project by the user or the AI. It can span successive Runs.

**Supervisor**:
The Agent responsible for coordinating one Delivery Task, with at most one live Run at a time.

**Native Turn**:
One execution within a T3 Thread, distinct from a Core Run.

**Recovery Task**:
An investigation assigned by the Supervisor, including any repairs it explicitly authorizes.

**Recovery Agent**:
The Agent responsible for one Recovery Task.

**Thread Observer**:
A deterministic observer of one Recovery Agent's native T3 conversation.
