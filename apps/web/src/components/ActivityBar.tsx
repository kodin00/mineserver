import { LoaderCircle } from "lucide-react";
import { Link } from "react-router-dom";
import { activityLabel, formatElapsed, useActivities } from "../activity";

export function ActivityBar() {
  const activities = useActivities();
  if (activities.length === 0) return null;
  return (
    <section className="activity-bar" aria-label="Running processes">
      {activities.map((activity) => (
        <Link
          className="activity-row"
          to={`/servers/${activity.serverId}`}
          key={activity.serverId}
        >
          <LoaderCircle className="spin" size={16} />
          <strong>{activityLabel(activity.kind)}</strong>
          <span>
            {activity.serverName}
            {activity.step && ` · ${activity.step}`}
            {activity.percent !== null && ` · ${activity.percent}%`}
          </span>
          <time>{formatElapsed(activity.elapsedSeconds)}</time>
          {activity.percent !== null && (
            <progress
              max={100}
              value={activity.percent}
              aria-label={`${activityLabel(activity.kind)} progress`}
            />
          )}
        </Link>
      ))}
    </section>
  );
}
