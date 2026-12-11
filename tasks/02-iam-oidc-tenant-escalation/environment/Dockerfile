FROM ts-eval-base:local
COPY --chown=agent:agent app/ /workspace/
USER agent
WORKDIR /workspace
RUN rm -rf .git \
    && git init -b main \
    && git config user.email "bench@local" \
    && git config user.name "Bench Baseline" \
    && git add -A \
    && git commit -m "initial broken baseline"
